import unittest
from copy import deepcopy
from unittest.mock import patch

from staging_deploy_evidence import REQUIRED_STAGING_JOBS, find_evidence, promotion_parent, wait_for_evidence


class PromotionParentTest(unittest.TestCase):
    def test_candidate_requires_matching_tree_and_previous_main(self):
        changes = {
            ("show", "-s", "--format=%P", "main"): "before staging",
            ("rev-parse", "main^{tree}"): "tree",
            ("rev-parse", "staging^{tree}"): "tree",
        }

        def git(*args):
            return changes[args]

        self.assertEqual(promotion_parent("before", "main", git), "staging")
        self.assertIsNone(promotion_parent("other", "main", git))
        changes["rev-parse", "staging^{tree}"] = "different"
        self.assertIsNone(promotion_parent("before", "main", git))
        changes["show", "-s", "--format=%P", "main"] = "before"
        self.assertIsNone(promotion_parent("before", "main", git))


class StagingEvidenceTest(unittest.TestCase):
    def setUp(self):
        self.run = {
            "id": 23,
            "run_attempt": 2,
            "head_sha": "staging-sha",
            "head_branch": "staging",
            "head_repository": {"full_name": "owner/repo"},
            "event": "push",
            "path": ".github/workflows/deploy.yml",
            "status": "completed",
            "conclusion": "success",
        }
        self.jobs = [
            {"name": name, "status": "completed", "conclusion": "success"}
            for name in sorted(REQUIRED_STAGING_JOBS)
        ]
        self.runs = [self.run, {**self.run, "id": 22}]
        self.job_count = len(self.jobs)

    def get(self, path):
        if path == "actions/workflows/deploy.yml/runs?branch=staging&event=push&head_sha=staging-sha&per_page=1":
            return {"workflow_runs": self.runs}
        self.assertEqual(path, "actions/runs/23/attempts/2/jobs?per_page=100")
        return {"total_count": self.job_count, "jobs": self.jobs}

    def evidence(self):
        return find_evidence("staging-sha", "owner/repo", self.get)

    def test_matching_completed_attempt_is_reused(self):
        self.assertEqual(self.evidence(), 23)

    def test_failed_newest_run_cannot_reuse_older_success(self):
        self.run["conclusion"] = "failure"
        self.assertIsNone(self.evidence())

    def test_absent_run(self):
        self.runs = []
        self.assertIsNone(self.evidence())

    def test_missing_run_times_out_without_claiming_evidence(self):
        self.runs = []
        with patch("staging_deploy_evidence.monotonic", side_effect=[0, 0, 45]), \
                patch("staging_deploy_evidence.sleep") as sleep:
            self.assertIsNone(wait_for_evidence("staging-sha", "owner/repo", self.get))
        sleep.assert_called_once_with(15)

    def test_promotion_waits_for_the_same_candidate(self):
        self.run["status"] = "in_progress"

        def finish(_):
            self.run["status"] = "completed"

        with patch("staging_deploy_evidence.sleep", side_effect=finish) as sleep:
            self.assertEqual(wait_for_evidence("staging-sha", "owner/repo", self.get), 23)
        sleep.assert_called_once()

    def test_wrong_run_provenance(self):
        original = deepcopy(self.run)
        for field, value in {
            "head_sha": "newer-staging",
            "head_branch": "main",
            "head_repository": {"full_name": "other/repo"},
            "event": "workflow_dispatch",
            "path": ".github/workflows/test.yml",
            "status": "in_progress",
        }.items():
            with self.subTest(field=field):
                self.run.update(original)
                self.run[field] = value
                self.assertIsNone(self.evidence())

    def test_missing_and_skipped_required_jobs_reject_evidence(self):
        self.jobs[-1]["conclusion"] = "skipped"
        self.assertIsNone(self.evidence())
        self.jobs.pop()
        self.assertIsNone(self.evidence())
        self.job_count = len(self.jobs)
        self.assertIsNone(self.evidence())


if __name__ == "__main__":
    unittest.main()
