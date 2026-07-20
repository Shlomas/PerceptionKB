import tempfile
import unittest
import json
from pathlib import Path

import server


class BehaviorFlowPilotTests(unittest.TestCase):
    def make_conversation(self, root: Path, repository: Path) -> Path:
        conversation = root / "pilot-conversation"
        server.initialize_conversation(conversation, "pilot-conversation", "Pilot conversation")
        server.set_conversation_repository(conversation, str(repository))
        return conversation

    def test_pilot_builds_behavior_data_assurance_and_provenance(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            repository = root / "repository"
            (repository / "client" / "src").mkdir(parents=True)
            (repository / "backend").mkdir()
            (repository / ".agent" / "context" / "codex").mkdir(parents=True)
            (repository / "client" / "src" / "main.ts").write_text(
                "function runSummaryAgent() {}\n"
                "function relinkSummaryContinuation() {}\n"
                "function saveConversationMessage() {}\n"
                "function saveConversationState() {}\n"
                "function renderConversationGraph() {}\n",
                encoding="utf-8",
            )
            (repository / "backend" / "server.py").write_text(
                "def save_conversation_message(directory, payload):\n    return payload\n",
                encoding="utf-8",
            )
            (repository / ".agent" / "context" / "codex" / "pilot.md").write_text(
                "Preserve M1 through R3. Move M4 after S123, keep R4 after M4, and test in isolation.\n",
                encoding="utf-8",
            )
            conversation = self.make_conversation(root, repository)

            result = server.analyze_behavior_flow_pilot(conversation, "default")
            knowledge = server.read_profile_knowledge(conversation, "default")
            categories = {note["categoryId"] for note in knowledge["notes"]}
            relations = {connection["relationId"] for connection in knowledge["connections"]}

            self.assertGreaterEqual(result["statistics"]["behaviorEntities"], 10)
            self.assertGreaterEqual(result["statistics"]["dataEntities"], 5)
            self.assertEqual(result["statistics"]["assuranceEntities"], 1)
            self.assertEqual(result["statistics"]["contextSources"], 1)
            self.assertEqual(result["statistics"]["missingImplementationBindings"], 0)
            self.assertTrue({"behaviorFlow", "dataState", "assurance", "strategy"}.issubset(categories))
            self.assertTrue({"contains", "next", "implements", "supported_by", "requires_evidence"}.issubset(relations))

    def test_summary_relink_moves_fourth_exchange_without_copying_it(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            repository = root / "repository"
            repository.mkdir()
            conversation = self.make_conversation(root, repository)
            chain = [
                ("M1", None, "user"), ("R1", "M1", "assistant"),
                ("M2", "R1", "user"), ("R2", "M2", "assistant"),
                ("M3", "R2", "user"), ("R3", "M3", "assistant"),
                ("M4", "R3", "user"), ("R4", "M4", "assistant"),
            ]
            for message_id, parent_id, role in chain:
                server.save_conversation_message(conversation, {
                    "id": message_id,
                    "parentMessageId": parent_id,
                    "role": role,
                    "content": f"Content for {message_id}",
                })
            server.save_conversation_message(conversation, {
                "id": "S123",
                "parentMessageId": None,
                "role": "summary",
                "content": "Summary of the first three exchanges",
                "synthetic": True,
                "summaryOf": {"startMessageId": "M1", "endMessageId": "R3", "continuationMessageId": "M4"},
            })

            server.change_conversation_message_parent(conversation, "M4", "S123")
            graph = server.read_conversation(conversation, include_graph=True)
            messages = {message["id"]: message for message in graph["messages"]}

            self.assertEqual(len(messages), 9)
            self.assertEqual(messages["R3"]["parentMessageId"], "M3")
            self.assertEqual(messages["M4"]["parentMessageId"], "S123")
            self.assertEqual(messages["R4"]["parentMessageId"], "M4")
            self.assertIsNone(messages["M1"]["parentMessageId"])
            self.assertIsNone(messages["S123"]["parentMessageId"])

    def test_conversation_importer_persists_messages_and_llm_knowledge(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            repository = root / "repository"
            source = repository / ".agent" / "context" / "codex"
            source.mkdir(parents=True)
            (source / "session.md").write_text(
                "---\n"
                "codex_session_id: session-1\n"
                "source: codex-vscode\n"
                "---\n\n"
                "# Feature discussion\n\n"
                "## 1. User\n\n_2026-07-20T10:00:00Z_\n\nThe graph must preserve the original path.\n\n"
                "## 2. Assistant\n\n_2026-07-20T10:01:00Z_\n\nI will move M4 after the summary without copying it.\n",
                encoding="utf-8",
            )
            conversation = self.make_conversation(root, repository)

            def fake_inference(_prompt, provider):
                self.assertEqual(provider, "local")
                return {
                    "text": json.dumps({
                        "entities": [
                            {"key": "preserve", "categoryId": "strategy", "title": "Preserve original path", "content": "The original path must remain intact.", "sourceMessageNumbers": [1]},
                            {"key": "move", "categoryId": "logic", "title": "Move fourth message", "content": "M4 moves after the summary without being copied.", "sourceMessageNumbers": [2]},
                        ],
                        "connections": [{"relationId": "implements", "sourceKey": "move", "targetKey": "preserve"}],
                    }),
                    "model": "fake-local",
                    "usage": {"inputTokens": 12, "cachedInputTokens": 0, "outputTokens": 8},
                }

            result = server.import_conversation_context(
                conversation,
                "default",
                {"pathSuffix": ".agent/context/codex", "inferenceProvider": "local"},
                inference=fake_inference,
            )
            graph = server.read_conversation(conversation, include_graph=True)
            knowledge = server.read_profile_knowledge(conversation, "default")
            imported = [message for message in graph["messages"] if message.get("statistics", {}).get("agentId") == "conversation-context-importer"]
            notes = [note for note in knowledge["notes"] if note.get("source", {}).get("agentId") == "conversation-context-importer"]
            connections = [connection for connection in knowledge["connections"] if connection.get("sourceInfo", {}).get("agentId") == "conversation-context-importer"]

            self.assertEqual(result["statistics"]["sourceFiles"], 1)
            self.assertEqual(result["statistics"]["importedMessages"], 2)
            self.assertEqual(len(imported), 2)
            self.assertEqual(imported[1]["parentMessageId"], imported[0]["id"])
            self.assertEqual({note["categoryId"] for note in notes}, {"strategy", "logic"})
            self.assertEqual(sum(connection["relationId"] == "implements" for connection in connections), 1)
            self.assertEqual(sum(connection["relationId"] == "derived_from" for connection in connections), 2)


if __name__ == "__main__":
    unittest.main()
