#!/usr/bin/env python3
"""Task-scoped Cue callback client. A request attempt is reserved before any I/O."""

import argparse
import datetime
import fcntl
import hashlib
import http.client
import json
import os
import re
import stat
import sys
import uuid
from urllib.parse import urlsplit


LIMIT = 12
MAX_FILE = 2 * 1024 * 1024
EVENT_KEYS = {"schema", "repositoryId", "dispatchId", "taskId", "deliveryId",
              "agentEndpoint", "agentCapability", "expiresAt"}
IDENTITY_KEYS = ("repositoryId", "taskId", "deliveryId", "dispatchId")
ACTIONS = {"claim": "claim_task", "message": "post_message", "result": "submit_result"}
RECEIPTS = {"claim": "claim", "message": "messages", "result": "result"}
PUBLIC_CODES = {"INVALID_INPUT", "INVALID_JSON", "EXECUTION_KEY_REQUIRED", "UNAUTHENTICATED",
                "ORIGIN_FORBIDDEN", "ACTION_FORBIDDEN", "MATERIAL_FORBIDDEN", "STATE_CONFLICT",
                "VERSION_CONFLICT", "CLAIM_CONFLICT", "EXECUTION_MISMATCH", "DISPATCH_COMPLETED",
                "DISPATCH_MISMATCH", "IDEMPOTENCY_CONFLICT", "RECOVERY_REQUIRED", "NOT_FOUND",
                "MATERIAL_CONTENT_UNAVAILABLE", "SERVICE_UNAVAILABLE", "READBACK_REQUIRED"}
NOFOLLOW = os.O_NOFOLLOW | os.O_NONBLOCK


class Issue(Exception):
    def __init__(self, code, recovery=False, **detail):
        self.code, self.recovery, self.detail = code, recovery, detail


def identifier(value):
    return isinstance(value, str) and bool(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,79}", value))


def prose(value):
    return (isinstance(value, str) and bool(value.strip()) and "\0" not in value
            and len(value.encode("utf-16-le")) <= 16000)


def encode(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, allow_nan=False).encode()


def decode(raw):
    def unique(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError("Duplicate JSON key")
        return result

    def invalid_constant(_value):
        raise ValueError("Invalid JSON constant")

    return json.loads(raw.decode("utf-8"), object_pairs_hook=unique, parse_constant=invalid_constant)


def digest(value):
    return "sha256:" + hashlib.sha256(value.encode()).hexdigest()


def private_fd(descriptor, mode, is_type):
    info = os.fstat(descriptor)
    if not is_type(info.st_mode) or stat.S_IMODE(info.st_mode) != mode or info.st_uid != os.getuid():
        raise Issue("PRIVATE_PATH_REQUIRED")


def private_json(path, directory=None):
    descriptor = os.open(path, os.O_RDONLY | NOFOLLOW, dir_fd=directory)
    with os.fdopen(descriptor, "rb") as source:
        private_fd(source.fileno(), 0o600, stat.S_ISREG)
        raw = source.read(MAX_FILE + 1)
    if len(raw) > MAX_FILE:
        raise Issue("FILE_TOO_LARGE")
    value = decode(raw)
    if not isinstance(value, dict):
        raise Issue("JSON_OBJECT_REQUIRED")
    return value


def endpoint_parts(value):
    if not re.fullmatch(r"http://(localhost|127\.0\.0\.1|\[::1\]|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net)(?::[1-9][0-9]{0,4})?/agent", value):
        raise Issue("INVALID_ENDPOINT")
    parts = urlsplit(value)
    if parts.hostname.endswith(".ts.net") and parts.port is None:
        raise Issue("INVALID_ENDPOINT")
    if parts.port is not None and parts.port > 65535:
        raise Issue("INVALID_ENDPOINT")
    return parts


def read_event(options):
    parts = endpoint_parts(options.endpoint)
    event = private_json(options.event_file)
    if (set(event) != EVENT_KEYS or event["schema"] != "workbench.agent-wake.v1"
            or event["repositoryId"] != options.repository or not identifier(options.repository)
            or event["agentEndpoint"] != options.endpoint
            or not all(identifier(event[key]) for key in IDENTITY_KEYS)
            or not re.fullmatch(r"T-[0-9]+", event["taskId"])
            or not isinstance(event["agentCapability"], str)
            or not re.fullmatch(r"[!-~]{32,512}", event["agentCapability"])):
        raise Issue("INVALID_WAKE_EVENT")
    try:
        expires = datetime.datetime.fromisoformat(event["expiresAt"].replace("Z", "+00:00"))
        if expires.utcoffset() is None:
            raise ValueError()
    except (AttributeError, ValueError):
        raise Issue("INVALID_WAKE_EVENT") from None
    return event, parts, expires


class Client:
    def __init__(self, event, parts, expires, directory, proxy):
        self.event, self.parts, self.expires = event, parts, expires
        self.directory, self.proxy = directory, proxy
        self.execution = str(uuid.uuid5(uuid.NAMESPACE_URL, "agentharbor-cue:" + event["dispatchId"]))
        self.name = self.execution + ".json"
        self.identity = {key: event[key] for key in IDENTITY_KEYS}
        self.binding = digest(encode(event).decode())
        try:
            self.state = private_json(self.name, directory)
        except FileNotFoundError:
            self.state = {"binding": self.binding, "requests": 0, "writes": {}, "materials": {}}
        count = self.state.get("requests")
        if self.state.get("binding") != self.binding or type(count) is not int or not 0 <= count <= LIMIT:
            raise Issue("STATE_BINDING_MISMATCH")

    def save(self):
        data = encode(self.state)
        if encode(self.event["agentCapability"])[1:-1] in data:
            raise Issue("STATE_CONTAINS_CAPABILITY")
        temporary = self.execution + "." + uuid.uuid4().hex + ".tmp"
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | NOFOLLOW,
                             0o600, dir_fd=self.directory)
        try:
            with os.fdopen(descriptor, "wb") as target:
                os.fchmod(target.fileno(), 0o600)
                target.write(data)
                target.flush()
                os.fsync(target.fileno())
            os.replace(temporary, self.name, src_dir_fd=self.directory, dst_dir_fd=self.directory)
            os.fsync(self.directory)
        finally:
            try:
                os.unlink(temporary, dir_fd=self.directory)
            except FileNotFoundError:
                pass

    def check_expiry(self):
        if datetime.datetime.now(datetime.timezone.utc) >= self.expires:
            raise Issue("CAPABILITY_EXPIRED", recovery=True)

    def check_call(self):
        self.check_expiry()
        if self.state["requests"] >= LIMIT:
            raise Issue("REQUEST_BUDGET_EXHAUSTED", recovery=True)

    def request(self, action=None, arguments=None):
        self.check_call()
        data = encode({"action": action, "arguments": arguments}) if action else None
        self.state["requests"] += 1
        self.save()
        host, port = ("127.0.0.1", 1055) if self.proxy else (self.parts.hostname, self.parts.port or 80)
        connection = http.client.HTTPConnection(host, port, timeout=10)
        target = self.event["agentEndpoint"] if self.proxy else self.parts.path
        headers = {"Host": self.parts.netloc, "Authorization": "Bearer " + self.event["agentCapability"],
                   "Content-Type": "application/json"}
        try:
            connection.request("POST" if action else "GET", target, data, headers)
            response = connection.getresponse()
            raw = response.read(MAX_FILE + 1)
            value = decode(raw) if len(raw) <= MAX_FILE else None
            if not isinstance(value, dict):
                raise Issue("INVALID_HTTP_RESPONSE", recovery=True, httpStatus=response.status)
            return response.status, value
        except (OSError, http.client.HTTPException, ValueError, RecursionError):
            raise Issue("HTTP_OUTCOME_UNKNOWN", recovery=True) from None
        finally:
            connection.close()

    def http_failure(self, status, value, *, recovery=False):
        code = value.get("code")
        code = code if isinstance(code, str) and code in PUBLIC_CODES else "UNEXPECTED_HTTP_STATUS"
        raise Issue(code, recovery=recovery or status >= 500, httpStatus=status)

    def snapshot(self):
        status, task = self.request()
        if status != 200:
            self.http_failure(status, task, recovery=any(entry.get("pending") for entry in self.state["writes"].values()))
        dispatch = task.get("dispatch")
        if (any(task.get(key) != self.event[key] for key in IDENTITY_KEYS if key != "dispatchId")
                or not isinstance(dispatch, dict) or dispatch.get("id") != self.event["dispatchId"]
                or not identifier(task.get("version"))):
            raise Issue("TASK_IDENTITY_MISMATCH")
        return task

    def lookup(self, step):
        return self.request("get_request", {"action": RECEIPTS[step], "idempotencyKey": self.key(step)})

    def key(self, step):
        return self.execution + "-" + step

    def completion(self, value):
        if (any(value.get(key) != self.event[key] for key in ("dispatchId", "deliveryId"))
                or value.get("executionId") != self.execution or not identifier(value.get("artifactId"))
                or type(value.get("artifactVersion")) is not int or value["artifactVersion"] != 1
                or not identifier(value.get("sourceRef")) or not isinstance(value.get("contentDigest"), str)
                or not re.fullmatch(r"sha256:[a-f0-9]{64}", value["contentDigest"])
                or (self.state.get("resultDigest") and value["contentDigest"] != self.state["resultDigest"])):
            raise Issue("RESULT_RECEIPT_MISMATCH", recovery=True)
        return {key: value[key] for key in ("artifactId", "artifactVersion", "sourceRef", "contentDigest")}

    def receipt(self, step, value):
        receipt = value.get("result")
        if (value.get("state") != "completed" or not identifier(value.get("operationId"))
                or not isinstance(receipt, dict) or not identifier(receipt.get("version"))
                or any(receipt.get(key) != self.event[key] for key in ("repositoryId", "taskId"))):
            raise Issue("RECEIPT_PENDING_OR_MISMATCH", recovery=True)
        result = {key: receipt[key] for key in ("repositoryId", "taskId", "version")}
        if step == "message":
            if not identifier(receipt.get("messageId")):
                raise Issue("MESSAGE_RECEIPT_MISMATCH", recovery=True)
            result["messageId"] = receipt["messageId"]
        if step == "result":
            self.state["completed"] = self.completion(receipt)
            result.update(self.state["completed"], **{key: receipt[key] for key in ("executionId", "dispatchId", "deliveryId")})
        write = self.state["writes"].setdefault(step, {})
        write.pop("pending", None)
        write["receipt"] = {"operationId": value["operationId"], "state": "completed", "result": result}
        self.save()
        return result

    def reconcile(self, step, *, allow_first=False):
        status, value = self.lookup(step)
        if status in {200, 202} and step not in self.state["writes"]:
            self.state["writes"][step] = {"pending": True}
            self.save()
        if status == 200:
            return self.receipt(step, value)
        if status == 404 and value.get("code") == "NOT_FOUND":
            if allow_first:
                return None
            raise Issue("UNRESOLVED_WRITE", recovery=True, step=step, httpStatus=status)
        if status == 202:
            raise Issue("UNRESOLVED_WRITE", recovery=True, step=step, httpStatus=status)
        self.http_failure(status, value, recovery=bool(self.state["writes"].get(step, {}).get("pending")))

    def write_arguments(self, step, version, fields):
        arguments = {"expectedVersion": version, "idempotencyKey": self.key(step), **fields}
        if len(encode({"action": ACTIONS[step], "arguments": arguments})) > 65536:
            raise Issue("REQUEST_BODY_TOO_LARGE")
        return arguments

    def write(self, step, version, fields=None, *, allow_claim=False, reserve_after=0):
        prior = self.state["writes"].get(step)
        if prior:
            if "receipt" in prior:
                return prior["receipt"]["result"]
            if "failure" in prior:
                raise Issue(**prior["failure"])
            return self.reconcile(step)
        if step == "claim":
            receipt = self.reconcile(step, allow_first=allow_claim)
            if receipt:
                return receipt
        self.check_call()
        if self.state["requests"] + 1 + reserve_after > LIMIT:
            raise Issue("INSUFFICIENT_REQUEST_BUDGET", recovery=True)
        arguments = self.write_arguments(step, version, fields or {})
        self.state["writes"][step] = {"pending": True, "arguments": arguments}
        self.save()
        try:
            status, value = self.request(ACTIONS[step], arguments)
        except Issue as error:
            if not error.recovery:
                raise
            return self.reconcile(step)
        if status == 200:
            try:
                return self.receipt(step, value)
            except Issue:
                return self.reconcile(step)
        if status == 202 or status >= 500:
            return self.reconcile(step)
        try:
            self.http_failure(status, value)
        except Issue as error:
            self.state["writes"][step] = {"arguments": arguments, "failure": {"code": error.code, **error.detail}}
            self.save()
            raise

    def find_completed(self, task):
        dispatch = task["dispatch"]
        if dispatch.get("state") != "completed":
            return False
        if self.state["writes"].get("result", {}).get("pending"):
            self.reconcile("result")
            return True
        artifacts = task.get("artifacts")
        matches = [item for item in artifacts if isinstance(item, dict)
                   and item.get("artifactId") == dispatch.get("artifactId")
                   and item.get("artifactVersion") == dispatch.get("artifactVersion")
                   and item.get("actor") == task.get("owner")] if isinstance(artifacts, list) else []
        if (task.get("state") != "delivered" or task.get("deliveryState") != "claimed"
                or not identifier(task.get("owner")) or len(matches) != 1):
            raise Issue("COMPLETED_TASK_MISMATCH", recovery=True)
        self.state["completed"] = self.completion(matches[0])
        self.save()
        return True

    def material(self, material_id):
        status, value = self.request("read_material", {"materialId": material_id})
        if status != 200:
            self.http_failure(status, value)
        body = value.get("body")
        if (value.get("id") != material_id or not isinstance(body, str) or "\0" in body
                or value.get("contentDigest") != digest(body)):
            raise Issue("MATERIAL_DIGEST_MISMATCH")
        if self.event["agentCapability"] in body:
            raise Issue("MATERIAL_CONTAINS_CAPABILITY")
        kind = value.get("kind")
        if not identifier(kind):
            raise Issue("INVALID_MATERIAL")
        return {"id": material_id, "contentDigest": value["contentDigest"], "body": body, "kind": kind}

    def prepare(self):
        if "completed" in self.state:
            return self.output()
        if "prepared" in self.state:
            self.check_expiry()
            return self.output(include_materials=True)
        task = self.snapshot()
        if self.find_completed(task):
            return self.output()
        refs = task.get("materialRefs")
        if (not isinstance(refs, list) or len(refs) > 33 or not all(identifier(ref) for ref in refs)
                or not all(prose(task.get(key)) for key in ("goal", "deliverable"))):
            raise Issue("INVALID_TASK_MATERIALS")
        if any(self.event["agentCapability"] in task[key] for key in ("goal", "deliverable")):
            raise Issue("MATERIAL_CONTAINS_CAPABILITY")
        available = task.get("availableActions")
        allow_claim = (task.get("state") == "assigned" and task.get("deliveryState") == "queued"
                       and isinstance(available, list) and "claim" in available)
        remaining = [ref for ref in dict.fromkeys(refs) if ref not in self.state["materials"]]
        # After materials, submit requires a task read and two writes.
        self.write("claim", task["version"], allow_claim=allow_claim, reserve_after=len(remaining) + 3)
        for ref in remaining:
            self.state["materials"][ref] = self.material(ref)
            self.save()
        self.state["prepared"] = {key: task[key] for key in ("goal", "deliverable")}
        self.save()
        return self.output(include_materials=True)

    def submit(self, result_file):
        if "completed" in self.state:
            return self.output()
        if "prepared" not in self.state:
            raise Issue("PREPARE_REQUIRED")
        result = private_json(result_file)
        if set(result) != {"summary", "body", "discussion"} or not all(prose(value) for value in result.values()):
            raise Issue("INVALID_RESULT_FILE")
        if any(self.event["agentCapability"] in value for value in result.values()):
            raise Issue("RESULT_CONTAINS_CAPABILITY")
        result_fields = {key: result[key] for key in ("summary", "body")}
        # Reserve room for the largest version token accepted by the Agent API.
        self.write_arguments("result", "v" * 80, result_fields)
        fingerprint = digest(encode(result).decode())
        if self.state.get("submissionFingerprint", fingerprint) != fingerprint:
            raise Issue("SUBMISSION_CHANGED")
        self.state.update(submissionFingerprint=fingerprint, resultDigest=digest(result["body"]))
        task = self.snapshot()
        if self.find_completed(task):
            return self.output()
        if (task.get("deliveryState") != "claimed" or task.get("state") in {"paused", "cancelled", "archived"}
                or task["dispatch"].get("state") not in {"running", "attention", "outcome_unknown"}):
            raise Issue("TASK_NOT_WRITABLE")
        message = self.write("message", task["version"], {"kind": "discussion", "body": result["discussion"]})
        self.write("result", message["version"], result_fields)
        return self.output()

    def output(self, *, include_materials=False):
        result = {**self.identity, "executionId": self.execution, "requestCount": self.state["requests"]}
        if "completed" in self.state:
            return {**result, "state": "completed", "result": self.state["completed"]}
        if "prepared" in self.state:
            result["state"] = "prepared"
            if include_materials:
                result.update(self.state["prepared"], materials=list(self.state["materials"].values()))
        else:
            result["state"] = "unprepared"
        result["unresolvedSteps"] = [step for step, entry in self.state["writes"].items() if "pending" in entry]
        return result


class Options(argparse.ArgumentParser):
    def error(self, _message):
        raise Issue("INVALID_ARGUMENTS")


def execute(options, event, parts, expires):
    try:
        os.mkdir(options.state_dir, 0o700)
    except FileExistsError:
        pass
    directory = os.open(options.state_dir, os.O_RDONLY | os.O_DIRECTORY | NOFOLLOW)
    try:
        private_fd(directory, 0o700, stat.S_ISDIR)
        descriptor = os.open("client.lock", os.O_RDWR | os.O_CREAT | NOFOLLOW, 0o600, dir_fd=directory)
        with os.fdopen(descriptor, "rb") as lock:
            private_fd(lock.fileno(), 0o600, stat.S_ISREG)
            try:
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Issue("STATE_BUSY", recovery=True) from None
            client = Client(event, parts, expires, directory, options.proxy)
            if options.command == "status":
                return client.output()
            if options.command == "submit":
                return client.submit(options.result_file)
            return client.prepare()
    finally:
        os.close(directory)


def main(argv=None):
    capability = None
    try:
        parser = Options(description=__doc__)
        parser.add_argument("command", choices=("prepare", "read", "submit", "status"))
        for argument in ("event-file", "state-dir", "endpoint", "repository"):
            parser.add_argument("--" + argument, required=True)
        parser.add_argument("--proxy", choices=("http://127.0.0.1:1055",))
        parser.add_argument("--result-file")
        options = parser.parse_args(argv)
        if (options.command == "submit") != bool(options.result_file):
            raise Issue("INVALID_ARGUMENTS")
        event, parts, expires = read_event(options)
        capability = event["agentCapability"]
        value, status = execute(options, event, parts, expires), 0
    except Issue as error:
        value = {"state": "recovery_required" if error.recovery else "failed", "code": error.code, **error.detail}
        status = 3 if error.recovery else 2
    except (OSError, ValueError, TypeError, KeyError, RecursionError):
        value, status = {"state": "failed", "code": "INVALID_LOCAL_INPUT_OR_STATE"}, 2
    output = json.dumps(value, ensure_ascii=True)
    if capability:
        output = output.replace(json.dumps(capability)[1:-1], "[redacted]")
    print(output)
    return status


if __name__ == "__main__":
    sys.exit(main())
