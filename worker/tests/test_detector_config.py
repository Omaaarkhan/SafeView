import unittest

from worker.app.process_video import DEFAULT_DETECTOR_CONFIG, merge_detector_config


class DetectorConfigTest(unittest.TestCase):
    def test_defaults_when_missing(self):
        merged = merge_detector_config({"config": {}})
        self.assertEqual(merged, DEFAULT_DETECTOR_CONFIG)

    def test_clamps_out_of_bounds_values(self):
        merged = merge_detector_config(
            {
                "config": {
                    "detector": {
                        "luminanceDeltaThreshold": 10,
                        "redDeltaThreshold": -1,
                        "minCoverageThreshold": -5,
                        "eventMergeGapSeconds": 100,
                        "confidenceThreshold": 2,
                    }
                }
            }
        )

        self.assertLessEqual(merged["luminanceDeltaThreshold"], 1.0)
        self.assertGreaterEqual(merged["redDeltaThreshold"], 0.01)
        self.assertGreaterEqual(merged["minCoverageThreshold"], 0.0001)
        self.assertLessEqual(merged["eventMergeGapSeconds"], 10.0)
        self.assertLessEqual(merged["confidenceThreshold"], 1.0)


if __name__ == "__main__":
    unittest.main()
