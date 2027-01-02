---
name: compare-failures
description: Check whether a failing project test already fails on the run’s base commit.
---

Keep the working tree intact. If the project allows it, run the smallest reproducer in a separate clean copy of the exact base, using the same inputs and tool versions. Compare the failing assertion, not just the exit code. Report both revisions and any differences in setup that could explain the result.
