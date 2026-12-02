import os
import sqlite3
import tempfile
import unittest
from unittest.mock import MagicMock, patch

TEMP_DIR = tempfile.TemporaryDirectory()
os.environ["RETAIL_DB_PATH"] = os.path.join(TEMP_DIR.name, "test.sqlite3")
os.environ.pop("GEMINI_API_KEY", None)
os.environ.pop("GEMINI_MODEL", None)
os.environ.pop("GEMINI_FALLBACK_MODELS", None)

from fastapi.testclient import TestClient

from app.database import get_table_counts, initialize_database
from app.main import app

# Clear .env values loaded during app import so unit tests stay isolated in local-demo mode.
os.environ.pop("GEMINI_API_KEY", None)
os.environ.pop("GEMINI_MODEL", None)
os.environ.pop("GEMINI_FALLBACK_MODELS", None)


class RetailSupportApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        initialize_database()
        cls.client_context = TestClient(app)
        cls.client = cls.client_context.__enter__()
        response = cls.client.post(
            "/auth/login",
            json={"email": "demo@retail.test", "password": "Demo123!"},
        )
        cls.token = response.json()["access_token"]
        cls.headers = {"Authorization": f"Bearer {cls.token}"}
        session_response = cls.client.post(
            "/chat/sessions",
            headers=cls.headers,
            json={"title": "Test conversation"},
        )
        cls.session_id = session_response.json()["session_id"]

    @classmethod
    def tearDownClass(cls):
        cls.client_context.__exit__(None, None, None)
        TEMP_DIR.cleanup()

    def test_seed_contains_one_thousand_rows_per_demo_table(self):
        self.assertEqual(
            get_table_counts(),
            {"customers": 1000, "products": 1000, "orders": 1000, "order_items": 1000},
        )

    def test_database_migrates_chat_messages_without_session_ids(self):
        legacy_path = os.path.join(TEMP_DIR.name, "legacy.sqlite3")
        connection = sqlite3.connect(legacy_path)
        connection.execute(
            """
            CREATE TABLE chat_messages (
                id INTEGER PRIMARY KEY,
                user_id INTEGER NOT NULL,
                question TEXT NOT NULL,
                answer TEXT NOT NULL,
                intent TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
            """
        )
        connection.execute(
            """
            INSERT INTO chat_messages (user_id, question, answer, intent, created_at)
            VALUES (1, 'Old question', 'Old answer', 'policy', '2025-01-01T00:00:00+00:00')
            """
        )
        connection.commit()
        connection.close()

        original_path = os.environ["RETAIL_DB_PATH"]
        os.environ["RETAIL_DB_PATH"] = legacy_path
        try:
            initialize_database()
            connection = sqlite3.connect(legacy_path)
            row = connection.execute(
                "SELECT session_id FROM chat_messages WHERE question = 'Old question'"
            ).fetchone()
            connection.close()
            self.assertIsNotNone(row[0])
        finally:
            os.environ["RETAIL_DB_PATH"] = original_path

    def test_login_rejects_bad_credentials(self):
        response = self.client.post(
            "/auth/login",
            json={"email": "demo@retail.test", "password": "not-the-password"},
        )
        self.assertEqual(response.status_code, 401)

    def test_chat_requires_login(self):
        response = self.client.post("/chat", json={"message": "Where is my order?"})
        self.assertEqual(response.status_code, 401)

    def test_order_question_uses_customer_scoped_order(self):
        response = self.client.post(
            "/chat",
            headers=self.headers,
            json={
                "message": "Can you check my latest order?",
                "session_id": self.session_id,
            },
        )
        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(payload["intent"], "order")
        self.assertIn("Order #1", payload["answer"])
        self.assertEqual(payload["llm_mode"], "local-demo")

    def test_return_question_uses_return_policy(self):
        response = self.client.post(
            "/chat",
            headers=self.headers,
            json={"message": "How do I return an item?", "session_id": self.session_id},
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["intent"], "returns")
        self.assertIn("30 days", response.json()["answer"])

    def test_stream_reports_specialist_and_response_progress(self):
        response = self.client.post(
            "/chat/stream",
            headers=self.headers,
            json={
                "message": "Where is my latest order?",
                "session_id": self.session_id,
            },
        )
        self.assertEqual(response.status_code, 200)
        events = [line[6:] for line in response.text.splitlines() if line.startswith("data: ")]
        payloads = [__import__("json").loads(event) for event in events]
        agents = [item["agent"] for item in payloads if item["type"] == "progress"]
        self.assertEqual(
            agents,
            ["intent_agent", "order_agent", "response_agent"],
        )
        self.assertEqual(payloads[-1]["type"], "answer")

    def test_chat_history_is_scoped_to_session_and_user(self):
        created = self.client.post(
            "/chat",
            headers=self.headers,
            json={
                "message": "What is your shipping policy?",
                "session_id": self.session_id,
            },
        )
        self.assertEqual(created.status_code, 200)
        response = self.client.get(
            f"/chat/sessions/{self.session_id}/messages",
            headers=self.headers,
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(len(response.json()["messages"]), 1)

        admin_login = self.client.post(
            "/auth/login",
            json={"email": "admin@retail.test", "password": "Admin123!"},
        )
        admin_headers = {
            "Authorization": f"Bearer {admin_login.json()['access_token']}"
        }
        admin_access = self.client.get(
            f"/chat/sessions/{self.session_id}/messages",
            headers=admin_headers,
        )
        self.assertEqual(admin_access.status_code, 404)

    def test_each_specialist_has_an_independent_endpoint(self):
        examples = {
            "order": "Where is my latest order?",
            "product": "Show me cotton shirts",
            "returns": "How do I return a product?",
            "loyalty": "How many rewards points do I have?",
            "policy": "What are the shipping options?",
        }
        for agent, question in examples.items():
            with self.subTest(agent=agent):
                response = self.client.post(
                    f"/agents/{agent}",
                    headers=self.headers,
                    json={"question": question},
                )
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json()["agent"], agent)
                self.assertTrue(response.json()["answer"])

    def test_policy_agent_returns_retrieved_rag_sources(self):
        response = self.client.post(
            "/agents/policy",
            headers=self.headers,
            json={"question": "How long does standard shipping take?"},
        )
        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertTrue(payload["sources"])
        self.assertEqual(payload["sources"][0]["title"], "Shipping")
        self.assertIn("3-5 business days", payload["context"])

    def test_chat_creates_a_session_when_id_is_omitted(self):
        response = self.client.post(
            "/chat",
            headers=self.headers,
            json={"message": "What payment methods can I use?"},
        )
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.json()["session_id"])
        sessions = self.client.get("/chat/sessions", headers=self.headers).json()["sessions"]
        self.assertIn(response.json()["session_id"], [item["session_id"] for item in sessions])

    def test_health_reports_default_gemini_model(self):
        response = self.client.get("/health")
        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(payload["llm_mode"], "local-demo")
        self.assertEqual(payload["gemini_model"], "gemini-2.5-flash")

    def test_gemini_response_uses_gemini_2_5_flash(self):
        mock_response = MagicMock()
        mock_response.status_code = 200
        mock_response.json.return_value = {
            "candidates": [
                {
                    "content": {
                        "parts": [
                            {"text": "Internal reasoning", "thought": True},
                            {"text": "Unused items can be returned within 30 days."},
                        ]
                    }
                }
            ]
        }
        with patch.dict(
            os.environ,
            {"GEMINI_API_KEY": "test-gemini-key", "GEMINI_MODEL": "gemini-2.5-flash"},
        ):
            with patch("app.graph.httpx.post", return_value=mock_response) as mock_post:
                response = self.client.post(
                    "/chat",
                    headers=self.headers,
                    json={"message": "How do I return an item?", "session_id": self.session_id},
                )

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(payload["answer"], "Unused items can be returned within 30 days.")
        self.assertEqual(payload["llm_mode"], "gemini:gemini-2.5-flash")
        mock_post.assert_called_once()
        self.assertEqual(
            mock_post.call_args.args[0],
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
        )
        self.assertEqual(mock_post.call_args.kwargs["headers"]["x-goog-api-key"], "test-gemini-key")

    def test_direct_agent_endpoint_uses_gemini_and_specialist_prompt(self):
        mock_response = MagicMock()
        mock_response.status_code = 200
        mock_response.json.return_value = {
            "candidates": [
                {"content": {"parts": [{"text": "Standard shipping takes 3-5 business days."}]}}
            ]
        }
        with patch.dict(
            os.environ,
            {"GEMINI_API_KEY": "test-gemini-key", "GEMINI_MODEL": "gemini-2.5-flash"},
        ):
            with patch("app.graph.httpx.post", return_value=mock_response) as mock_post:
                response = self.client.post(
                    "/agents/policy",
                    headers=self.headers,
                    json={"question": "How long does shipping take?"},
                )

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(payload["agent"], "policy")
        self.assertEqual(payload["llm_mode"], "gemini:gemini-2.5-flash")
        self.assertTrue(payload["sources"])
        sent_body = mock_post.call_args.kwargs["json"]
        self.assertIn(
            "store-policy specialist",
            sent_body["systemInstruction"]["parts"][0]["text"],
        )

    def test_gemini_retries_transient_503_and_succeeds(self):
        overloaded = MagicMock()
        overloaded.status_code = 503
        overloaded.reason_phrase = "Service Unavailable"
        overloaded.headers = {}
        overloaded.json.return_value = {
            "error": {"code": 503, "message": "This model is currently experiencing high demand."}
        }

        ok_response = MagicMock()
        ok_response.status_code = 200
        ok_response.json.return_value = {
            "candidates": [
                {"content": {"parts": [{"text": "Returns are accepted within 30 days."}]}}
            ]
        }

        with patch.dict(
            os.environ,
            {"GEMINI_API_KEY": "test-gemini-key", "GEMINI_MODEL": "gemini-2.5-flash"},
        ):
            with (
                patch("app.graph.time.sleep") as mock_sleep,
                patch("app.graph.httpx.post", side_effect=[overloaded, ok_response]) as mock_post,
            ):
                response = self.client.post(
                    "/chat",
                    headers=self.headers,
                    json={"message": "How do I return an item?", "session_id": self.session_id},
                )

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(payload["answer"], "Returns are accepted within 30 days.")
        self.assertEqual(payload["llm_mode"], "gemini:gemini-2.5-flash")
        self.assertEqual(mock_post.call_count, 2)
        mock_sleep.assert_called_once()

    def test_gemini_falls_back_after_repeated_503(self):
        overloaded = MagicMock()
        overloaded.status_code = 503
        overloaded.reason_phrase = "Service Unavailable"
        overloaded.headers = {}
        overloaded.json.return_value = {
            "error": {"code": 503, "message": "This model is currently experiencing high demand."}
        }

        fallback_ok = MagicMock()
        fallback_ok.status_code = 200
        fallback_ok.json.return_value = {
            "candidates": [
                {"content": {"parts": [{"text": "Fallback response within 30 days."}]}}
            ]
        }

        with patch.dict(
            os.environ,
            {
                "GEMINI_API_KEY": "test-gemini-key",
                "GEMINI_MODEL": "gemini-2.5-flash",
                "GEMINI_FALLBACK_MODELS": "gemini-3.5-flash-lite",
            },
        ):
            with (
                patch("app.graph.time.sleep"),
                patch(
                    "app.graph.httpx.post",
                    side_effect=[overloaded, overloaded, overloaded, fallback_ok],
                ) as mock_post,
            ):
                response = self.client.post(
                    "/chat",
                    headers=self.headers,
                    json={"message": "How do I return an item?", "session_id": self.session_id},
                )

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(payload["answer"], "Fallback response within 30 days.")
        self.assertEqual(payload["llm_mode"], "gemini:gemini-3.5-flash-lite")
        self.assertEqual(mock_post.call_count, 4)
        self.assertIn("gemini-3.5-flash-lite:generateContent", mock_post.call_args.args[0])

    def test_gemini_surfaces_error_when_all_models_503(self):
        overloaded = MagicMock()
        overloaded.status_code = 503
        overloaded.reason_phrase = "Service Unavailable"
        overloaded.headers = {}
        overloaded.json.return_value = {
            "error": {"code": 503, "message": "This model is currently experiencing high demand."}
        }

        with patch.dict(
            os.environ,
            {
                "GEMINI_API_KEY": "test-gemini-key",
                "GEMINI_MODEL": "gemini-2.5-flash",
                "GEMINI_FALLBACK_MODELS": "gemini-3.5-flash-lite",
            },
        ):
            with (
                patch("app.graph.time.sleep"),
                patch("app.graph.httpx.post", return_value=overloaded),
            ):
                response = self.client.post(
                    "/chat",
                    headers=self.headers,
                    json={"message": "How do I return an item?", "session_id": self.session_id},
                )

        self.assertEqual(response.status_code, 502)
        self.assertIn("503", response.json()["detail"])
        self.assertIn("high demand", response.json()["detail"])

    def test_gemini_does_not_retry_401_client_error(self):
        unauthorized = MagicMock()
        unauthorized.status_code = 401
        unauthorized.reason_phrase = "Unauthorized"
        unauthorized.headers = {}
        unauthorized.json.return_value = {
            "error": {"code": 401, "message": "API key not valid."}
        }

        with patch.dict(
            os.environ,
            {"GEMINI_API_KEY": "bad-key", "GEMINI_MODEL": "gemini-2.5-flash"},
        ):
            with patch("app.graph.httpx.post", return_value=unauthorized) as mock_post:
                response = self.client.post(
                    "/chat",
                    headers=self.headers,
                    json={"message": "How do I return an item?", "session_id": self.session_id},
                )

        self.assertEqual(response.status_code, 502)
        self.assertIn("API key not valid.", response.json()["detail"])
        mock_post.assert_called_once()


if __name__ == "__main__":
    unittest.main()
