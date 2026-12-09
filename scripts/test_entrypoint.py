"""Verify literal secret handling in the locally built production image."""
from pathlib import Path
import subprocess
import tempfile
import unittest
import os


class StarterEntrypointTests(unittest.TestCase):
    def test_literal_secret_entrypoint(self):
        # Values are data even when they look like shell syntax; never eval/source.
        value = "$(touch /tmp/neander-entrypoint-executed) equals= quote'\" # dollar$"
        with tempfile.TemporaryDirectory() as tmp:
            bundle = Path(tmp) / "environment"
            bundle.write_text(f"SENTINEL={value}\n")
            bundle.chmod(0o644)  # Fake sentinel readable by each non-root image user.
            command = ["node", "-e", "if(require('fs').existsSync('/tmp/neander-entrypoint-executed'))process.exit(2);process.stdout.write(process.env.SENTINEL)"]
            result = subprocess.run([
                "docker", "run", "--rm", "-v", f"{bundle}:/run/secrets/neander_environment:ro",
                os.environ.get('NEANDER_TEMPLATE_IMAGE', 'neander-app-starter:ci'), *command,
            ], capture_output=True, text=True, timeout=30, check=True)
            self.assertEqual(result.stdout, value)

    def test_runtime_can_execute_the_aws_credential_process(self):
        with tempfile.TemporaryDirectory() as tmp:
            helper = Path(tmp) / "credentials-helper"
            helper.write_text("printf '%s' credential-process-ran\n")
            helper.chmod(0o644)  # Models the read-only helper mount in Cloud Run.
            program = (
                "const {execSync} = require('node:child_process');"
                "process.stdout.write(execSync('/bin/sh /run/neander-aws/credentials-helper'));"
            )
            result = subprocess.run([
                "docker", "run", "--rm", "--network", "none",
                "-v", f"{helper}:/run/neander-aws/credentials-helper:ro",
                os.environ.get('NEANDER_TEMPLATE_IMAGE', 'neander-app-starter:ci'), "node", "-e", program,
            ], capture_output=True, text=True, timeout=30, check=True)
            self.assertEqual(result.stdout, "credential-process-ran")


if __name__ == "__main__":
    unittest.main()
