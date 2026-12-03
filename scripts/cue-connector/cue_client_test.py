import datetime
import fcntl
import hashlib
import json
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


CLIENT = Path(__file__).with_name("cue_client.py")
CAPABILITY = "local-fixture-capability-never-used-outside-this-test"
MATERIAL = '第一行\nPart "two", slash \\ and 🐈. '
RESULT = {"summary": '摘要 "one"', "body": '结果 "two"\n第二行 🐈', "discussion": '讨论 \\ "three"'}
EXECUTION = str(uuid.uuid5(uuid.NAMESPACE_URL, "agentharbor-cue:demo-dispatch"))


def digest(body):
    return "sha256:" + hashlib.sha256(body.encode("utf-8")).hexdigest()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, _format, *_args):
        pass

    def do_GET(self):
        self.respond(None)

    def do_POST(self):
        self.respond(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))

    def respond(self, body):
        fixture = self.server.fixture
        fixture.calls.append((self.path, self.headers["Authorization"], body))
        status, value = fixture.respond(body)
        if status is None:
            self.connection.shutdown(socket.SHUT_RDWR)
            self.connection.close()
            return
        self.send_response(status)
        if status == 307:
            self.send_header("Location", "/capture")
        self.end_headers()
        self.wfile.write(json.dumps(value).encode())


class Fixture:
    def __init__(self):
        self.calls = []
        self.task = {"repositoryId": "repo-demo", "taskId": "T-001", "deliveryId": "demo-delivery",
                     "version": "v1", "state": "assigned", "deliveryState": "queued", "owner": "cue-user",
                     "dispatch": {"id": "demo-dispatch", "state": "accepted"}, "availableActions": ["claim"],
                     "goal": 'Check "this".', "deliverable": "One sentence.", "materialRefs": ["material-one"],
                     "artifacts": []}
        self.receipts = {}
        self.attempted = []
        self.bad_digest = False
        self.redirect = False
        self.drop_before = set()
        self.drop_after = set()
        self.lookup_error = None
        self.bad_result = False

    def respond(self, body):
        if body is None:
            return (307, {"test": "redirect"}) if self.redirect else (200, self.task)
        action, args = body["action"], body["arguments"]
        if action == "get_request":
            key = (args["action"], args["idempotencyKey"])
            if self.lookup_error:
                return self.lookup_error
            return (200, self.receipts[key]) if key in self.receipts else (404, {"code": "NOT_FOUND"})
        if action == "read_material":
            return 200, {"id": args["materialId"], "body": MATERIAL, "kind": "text",
                         "contentDigest": digest("modified" if self.bad_digest else MATERIAL), "trace": CAPABILITY}
        self.attempted.append(action)
        if action in self.drop_before:
            return None, None
        if self.task["version"] != args["expectedVersion"]:
            return 409, {"code": "VERSION_CONFLICT", "message": CAPABILITY}
        version = "v" + str(int(self.task["version"][1:]) + 1)
        self.task["version"] = version
        receipt = {"operationId": "op-" + version, "state": "completed",
                   "result": {"repositoryId": "repo-demo", "taskId": "T-001", "version": version}}
        if action == "claim_task":
            internal = "claim"
            self.task.update(state="confirmed", deliveryState="claimed", availableActions=["messages", "artifacts"])
            self.task["dispatch"]["state"] = "running"
        elif action == "post_message":
            internal = "messages"
            receipt["result"]["messageId"] = "one-message"
        elif action == "submit_result":
            internal = "result"
            result = {"dispatchId": "demo-dispatch", "deliveryId": "demo-delivery", "executionId": EXECUTION,
                      "artifactId": "one-artifact", "artifactVersion": 1, "sourceRef": "agent-result-one",
                      "contentDigest": digest("incorrect" if self.bad_result else args["body"])}
            receipt["result"].update(result)
            self.task.update(state="delivered", availableActions=[], artifacts=[{**result, "actor": "cue-user"}])
            self.task["dispatch"].update(state="completed", artifactId="one-artifact", artifactVersion=1)
        else:
            return 422, {"code": "INVALID_INPUT"}
        self.receipts[(internal, args["idempotencyKey"])] = receipt
        return (None, None) if action in self.drop_after else (200, receipt)


class CueClientTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.state = self.root / "state"
        self.fixture = Fixture()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.fixture = self.fixture
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self.thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.thread.join)
        self.addCleanup(self.server.shutdown)
        self.endpoint = f"http://127.0.0.1:{self.server.server_port}/agent"
        expires = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=5)
        self.event = {"schema": "workbench.agent-wake.v1", "repositoryId": "repo-demo", "dispatchId": "demo-dispatch",
                      "taskId": "T-001", "deliveryId": "demo-delivery", "agentEndpoint": self.endpoint,
                      "agentCapability": CAPABILITY, "expiresAt": expires.isoformat()}
        self.private_file("event.json", self.event)
        self.private_file("result.json", RESULT)

    def private_file(self, name, body):
        path = self.root / name
        path.write_text(json.dumps(body), encoding="utf-8")
        path.chmod(0o600)

    def cli(self, action, expected=0, *extras):
        args = [sys.executable, str(CLIENT), action, "--event-file", str(self.root / "event.json"),
                "--state-dir", str(self.state), "--endpoint", self.endpoint, "--repository", "repo-demo"]
        if action == "submit":
            args += ["--result-file", str(self.root / "result.json")]
        process = subprocess.run(args + list(extras), capture_output=True, text=True, timeout=12)
        self.assertNotIn(CAPABILITY, process.stdout + process.stderr)
        self.assertNotIn(self.endpoint, process.stdout + process.stderr)
        self.assertEqual(process.stderr, "")
        self.assertEqual(process.returncode, expected, process.stdout)
        return json.loads(process.stdout)

    def actions(self):
        return ["GET" if body is None else body["action"] for _, _, body in self.fixture.calls]

    def test_round_trip_preserves_unicode_and_quotes_and_deduplicates(self):
        preparation = self.cli("prepare")
        self.assertEqual(preparation["materials"][0]["body"], MATERIAL)
        self.assertNotIn("materials", self.cli("status"))
        self.assertEqual(preparation, self.cli("read"))
        self.assertEqual(preparation, self.cli("prepare"))
        completed = self.cli("submit")
        self.assertEqual(completed["executionId"], EXECUTION)
        self.assertEqual(completed["result"]["contentDigest"], digest(RESULT["body"]))
        self.assertEqual(completed, self.cli("submit"))
        self.assertEqual(completed, self.cli("prepare"))
        self.assertEqual(completed["requestCount"], 7)
        self.assertEqual(self.actions(), ["GET", "get_request", "claim_task", "read_material", "GET",
                                          "post_message", "submit_result"])
        self.assertTrue(all(path == "/agent" and token == "Bearer " + CAPABILITY
                            for path, token, _ in self.fixture.calls))
        writes = [item[2] for item in self.fixture.calls if item[2] and item[2]["action"] in self.fixture.attempted]
        self.assertEqual(len(writes), 3)
        for write, suffix, version in zip(writes, ("claim", "message", "result"), ("v1", "v2", "v3")):
            self.assertEqual(write["arguments"]["idempotencyKey"], EXECUTION + "-" + suffix)
            self.assertEqual(write["arguments"]["expectedVersion"], version)
        self.assertEqual(writes[1]["arguments"]["body"], RESULT["discussion"])
        self.assertEqual(writes[2]["arguments"]["body"], RESULT["body"])
        self.assertEqual(writes[2]["arguments"]["summary"], RESULT["summary"])
        self.assertEqual(self.state.stat().st_mode & 0o777, 0o700)
        for file in self.state.iterdir():
            self.assertEqual(file.stat().st_mode & 0o777, 0o600)
            self.assertNotIn(CAPABILITY, file.read_text())
        recorded = json.loads((self.state / (EXECUTION + ".json")).read_text())["writes"]
        for write, suffix, action in zip(writes, ("claim", "message", "result"), ("claim", "messages", "result")):
            self.assertEqual(recorded[suffix]["arguments"], write["arguments"])
            self.assertEqual(recorded[suffix]["receipt"], self.fixture.receipts[(action, EXECUTION + "-" + suffix)])

    def test_lost_success_responses_reconcile_with_original_request_keys(self):
        self.fixture.drop_after.update(("claim_task", "post_message", "submit_result"))
        self.cli("prepare")
        output = self.cli("submit")
        self.assertEqual(output["requestCount"], 10)
        self.assertEqual(self.fixture.attempted, ["claim_task", "post_message", "submit_result"])
        lookups = [body["arguments"] for _, _, body in self.fixture.calls if body and body["action"] == "get_request"]
        self.assertEqual(lookups, [{"action": action, "idempotencyKey": EXECUTION + "-" + suffix}
                                   for action, suffix in (("claim", "claim"), ("claim", "claim"),
                                                          ("messages", "message"), ("result", "result"))])

    def test_unknown_claim_with_missing_receipt_stops_and_never_resends(self):
        self.fixture.drop_before.add("claim_task")
        self.assertEqual(self.cli("prepare", 3)["code"], "UNRESOLVED_WRITE")
        self.fixture.drop_before.clear()
        self.assertEqual(self.cli("prepare", 3)["code"], "UNRESOLVED_WRITE")
        self.assertEqual(self.fixture.attempted, ["claim_task"])

    def test_preexisting_pending_claim_never_sends_on_later_404(self):
        self.fixture.lookup_error = (202, {"operationId": "op-v2", "state": "outcome_unknown"})
        self.assertEqual(self.cli("prepare", 3)["code"], "UNRESOLVED_WRITE")
        self.fixture.lookup_error = None
        self.assertEqual(self.cli("prepare", 3)["code"], "UNRESOLVED_WRITE")
        self.assertEqual(self.fixture.attempted, [])

    def test_unknown_result_resumes_by_reading_receipt_in_next_process(self):
        self.cli("prepare")
        self.fixture.drop_after.add("submit_result")
        self.fixture.lookup_error = (202, {"operationId": "op-v4", "state": "outcome_unknown"})
        self.assertEqual(self.cli("submit", 3)["code"], "UNRESOLVED_WRITE")
        self.assertEqual(self.cli("status")["unresolvedSteps"], ["result"])
        self.fixture.lookup_error = None
        self.assertEqual(self.cli("submit")["state"], "completed")
        self.assertEqual(self.fixture.attempted, ["claim_task", "post_message", "submit_result"])

    def test_unknown_discussion_resumes_without_reposting(self):
        self.cli("prepare")
        self.fixture.drop_after.add("post_message")
        self.fixture.lookup_error = (202, {"operationId": "op-v3", "state": "outcome_unknown"})
        self.assertEqual(self.cli("submit", 3)["code"], "UNRESOLVED_WRITE")
        recorded = json.loads((self.state / (EXECUTION + ".json")).read_text())["writes"]
        self.assertTrue(recorded["message"]["pending"])
        self.assertEqual(recorded["message"]["arguments"]["body"], RESULT["discussion"])
        self.assertNotIn(CAPABILITY, json.dumps(recorded))
        self.fixture.lookup_error = None
        self.assertEqual(self.cli("submit")["requestCount"], 10)
        self.assertEqual(self.fixture.attempted, ["claim_task", "post_message", "submit_result"])

    def test_wrong_identity_is_read_only(self):
        self.fixture.task["dispatch"]["id"] = "different-dispatch"
        self.assertEqual(self.cli("prepare", 2)["code"], "TASK_IDENTITY_MISMATCH")
        self.assertEqual(self.actions(), ["GET"])

    def test_bad_digest_blocks_prepare_and_submit(self):
        self.fixture.bad_digest = True
        self.assertEqual(self.cli("prepare", 2)["code"], "MATERIAL_DIGEST_MISMATCH")
        self.assertEqual(self.cli("submit", 2)["code"], "PREPARE_REQUIRED")
        self.assertEqual(self.fixture.attempted, ["claim_task"])

    def test_wrong_result_digest_remains_unresolved_without_another_write(self):
        self.cli("prepare")
        self.fixture.bad_result = True
        for _ in range(2):
            self.assertEqual(self.cli("submit", 3)["code"], "RESULT_RECEIPT_MISMATCH")
        self.assertEqual(self.fixture.attempted, ["claim_task", "post_message", "submit_result"])

    def test_oversized_result_is_rejected_before_any_submission(self):
        self.cli("prepare")
        prose = ("\x01" * 7999) + "X"
        self.private_file("result.json", {**RESULT, "summary": prose, "body": prose})
        self.assertEqual(self.cli("submit", 2)["code"], "REQUEST_BODY_TOO_LARGE")
        self.assertEqual(self.fixture.attempted, ["claim_task"])

    def test_budget_is_shared_by_each_invocation(self):
        self.fixture.task["materialRefs"] = [f"mat-{n}" for n in range(12)]
        self.assertEqual(self.cli("prepare", 3)["code"], "INSUFFICIENT_REQUEST_BUDGET")
        self.assertEqual(self.actions(), ["GET", "get_request"])
        for _ in range(4):
            self.assertEqual(self.cli("prepare", 3)["code"], "INSUFFICIENT_REQUEST_BUDGET")
        self.assertEqual(self.cli("prepare", 3)["code"], "REQUEST_BUDGET_EXHAUSTED")
        self.assertEqual(self.cli("prepare", 3)["code"], "REQUEST_BUDGET_EXHAUSTED")
        self.assertEqual(len(self.fixture.calls), 12)
        self.assertEqual(self.fixture.attempted, [])
        self.assertEqual(self.cli("status")["requestCount"], 12)

    def test_redirect_is_never_followed(self):
        self.fixture.redirect = True
        self.assertEqual(self.cli("prepare", 2)["httpStatus"], 307)
        self.assertEqual(self.actions(), ["GET"])

    def test_permissions_and_exact_wake_fields(self):
        (self.root / "event.json").chmod(0o644)
        self.assertEqual(self.cli("prepare", 2)["code"], "PRIVATE_PATH_REQUIRED")
        self.private_file("event.json", {**self.event, "unexpected": CAPABILITY})
        self.assertEqual(self.cli("prepare", 2)["code"], "INVALID_WAKE_EVENT")
        self.private_file("event.json", self.event)
        self.assertEqual(self.cli("prepare", 2, "--endpoint", "http://external.invalid/agent")["code"], "INVALID_ENDPOINT")
        self.assertEqual(self.actions(), [])

    def test_second_process_cannot_enter_locked_state(self):
        self.cli("status")
        with (self.state / "client.lock").open("rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(self.cli("prepare", 3)["code"], "STATE_BUSY")
        self.assertEqual(self.actions(), [])


if __name__ == "__main__":
    unittest.main()
