from unittest import TestCase
from unittest.mock import Mock

from scaffold.railway_readiness import ready


class RailwayReadinessTests(TestCase):
    def test_only_the_expected_staging_commit_checks_postgres(self):
        commit = "a" * 40
        env = {"APP_ENV": "staging", "RAILWAY_GIT_COMMIT_SHA": commit}
        postgres = Mock(return_value=True)
        self.assertFalse(ready(commit, {}, postgres))
        self.assertFalse(ready(commit, {**env, "APP_ENV": "production"}, postgres))
        self.assertFalse(ready("b" * 40, env, postgres))
        postgres.assert_not_called()
        self.assertTrue(ready(commit, env, postgres))
        postgres.assert_called_once_with()

    def test_a_matching_commit_is_unready_when_postgres_is_unavailable(self):
        commit = "a" * 40
        env = {"APP_ENV": "staging", "RAILWAY_GIT_COMMIT_SHA": commit}
        self.assertFalse(ready(commit, env, lambda: False))
