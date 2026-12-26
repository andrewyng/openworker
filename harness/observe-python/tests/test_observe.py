import asyncio
import unittest
from unittest.mock import patch

from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
)

from openworker import observe


class Tests(unittest.TestCase):
    def setUp(self):
        self.req = patch("requests.Session.post").start()
        self.req.return_value.__enter__.return_value.status_code = 200
        self.addCleanup(patch.stopall)
        self.addCleanup(observe.shutdown)
        self.export = {
            "test_set": {"id": "test", "rev": 3},
            "cases": [{"id": "x", "inputs": ["hello", "again"]}],
        }

    def init(self, capture=True):
        observe.init(
            project="demo",
            token="test",
            endpoint="http://localhost:7000",
            capture_content=capture,
            tools_complete=True,
        )

    def spans(self):
        observe.flush()
        spans = []
        for call in self.req.call_args_list:
            self.assertFalse(call.kwargs["allow_redirects"])
            for resource in ExportTraceServiceRequest.FromString(
                call.kwargs["data"]
            ).resource_spans:
                for scope in resource.scope_spans:
                    for s in scope.spans:
                        spans.append(
                            {
                                a.key: getattr(a.value, a.value.WhichOneof("value"))
                                for a in s.attributes
                            }
                        )
        return spans

    def test_guardrail_metadata_without_content(self):
        self.init(capture=False)
        with self.assertRaises(RuntimeError):
            observe.guardrail("consent", action="block")
        with observe.session("s", agent="billing", complete=True):
            with self.assertRaises(ValueError):
                observe.guardrail("consent", action="unknown")
            observe.guardrail("consent", action="block", tool="refund")
        event = self.spans()[0]
        self.assertEqual(event["observe.guardrail.name"], "consent")
        self.assertEqual(event["observe.guardrail.action"], "block")
        self.assertEqual(event["observe.guardrail.tool"], "refund")
        self.assertNotIn("observe.complete", event)
        self.assertNotIn("input.value", event)

    def test_manual(self):
        self.init()

        @observe.tool
        def check(x):
            return x

        @observe.model
        def llm():
            return {
                "model": "test",
                "usage": {"prompt_tokens": 10, "completion_tokens": 3},
            }

        @observe.agent(name="one")
        def ask(message, session_id):
            llm()
            return check(message)

        self.assertEqual(ask("hey", "sid"), "hey")
        items = self.spans()
        self.assertEqual(len(items), 3)
        self.assertEqual(items[0]["llm.token_count.prompt"], 10)
        self.assertEqual(items[1]["tool.name"], "check")
        self.assertEqual(items[2]["input.value"], "hey")
        self.assertEqual({s["session.id"] for s in items}, {"sid"})

    def test_private(self):
        self.init(False)

        @observe.agent(name="demo")
        def chat(message, session_id):
            raise ValueError(message)

        with self.assertRaisesRegex(ValueError, "sensitive"):
            chat("sensitive", "s")
        self.assertEqual(len(self.spans()), 1)
        self.assertNotIn(b"sensitive", self.req.call_args.kwargs["data"])

    def test_interleaving(self):
        self.init()

        @observe.tool
        async def check(q):
            await asyncio.sleep(0)
            return q

        @observe.agent(name="demo")
        async def chat(message, session_id):
            return await check(message)

        async def run():
            return await asyncio.gather(chat("first", "a"), chat("second", "b"))

        self.assertEqual(asyncio.run(run()), ["first", "second"])
        for span in self.spans():
            self.assertEqual(
                span["output.value"], {"a": "first", "b": "second"}[span["session.id"]]
            )

    def test_run(self):
        self.init()

        @observe.agent(name="demo")
        def reply(message):
            return message

        with observe.test_run(
            test_set=self.export, agent="demo", variation="b", run="demo"
        ) as batch:
            for case in batch.cases():
                for _ in case.inputs:
                    with case.turn() as q:
                        reply(q)
        a, b = self.spans()
        self.assertEqual(a["session.id"], b["session.id"])
        self.assertEqual(a["openworker.case.id"], "x")
        self.assertEqual(a["openworker.test_set.revision"], "3")
        self.assertFalse(a["observe.complete"])
        self.assertTrue(b["observe.complete"])

    def test_reject_answers(self):
        self.init()
        self.export["cases"][0]["expected"] = "secret"
        with (
            self.assertRaises(ValueError),
            observe.test_run(test_set=self.export, agent="demo", variation="b"),
        ):
            pass
        self.assertFalse(self.req.called)

    def test_no_plaintext_remote(self):
        with self.assertRaises(ValueError):
            observe.init(project="x", endpoint="http://example.com", token="secret")
