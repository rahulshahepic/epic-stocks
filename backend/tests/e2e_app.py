"""App entry point for the disposable Playwright backend."""
import os
from datetime import date

if os.getenv('E2E_TEST') != '1':
    raise RuntimeError('Use main:app outside the E2E runner.')

from main import app as app
from app.routers import epic_import, trial


class ImportDate(date):
    @classmethod
    def today(cls):
        # Keep the import prompts testable in January and February while using
        # the same price year as the browser. Leave the rest of the app on wall time.
        today = date.today()
        return max(today, date(today.year, 3, 1))


epic_import.date = ImportDate
trial._date = ImportDate
