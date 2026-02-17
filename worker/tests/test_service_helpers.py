import os
import unittest

from worker.app import service


class ServiceHelpersTest(unittest.TestCase):
    def test_stage_transitions(self):
        self.assertTrue(service.is_valid_stage_transition("queued", "detecting"))
        self.assertTrue(service.is_valid_stage_transition("failed", "queued"))
        self.assertFalse(service.is_valid_stage_transition("done", "queued"))
        self.assertFalse(service.is_valid_stage_transition("uploaded", "done"))

    def test_retry_delay(self):
        original = os.environ.get("RETRY_DELAY_SECONDS_BASE")
        os.environ["RETRY_DELAY_SECONDS_BASE"] = "30"
        try:
            self.assertEqual(service.compute_retry_delay_seconds(1), 30)
            self.assertEqual(service.compute_retry_delay_seconds(2), 60)
            self.assertEqual(service.compute_retry_delay_seconds(3), 120)
        finally:
            if original is None:
                os.environ.pop("RETRY_DELAY_SECONDS_BASE", None)
            else:
                os.environ["RETRY_DELAY_SECONDS_BASE"] = original


if __name__ == "__main__":
    unittest.main()
