# openworker-computer-tools

The `computer.use` tool for OpenWorker engines that run on the user's own machine.
It observes the primary display and sends one bounded input action at a time.
Windows only in this version; on other platforms it reports `unsupported_platform`.

Registering the tool grants nothing. An action runs only when the agent's tool
list names `computer.use`, the application has granted a time-limited lease
through `tool/control` after the user agreed, and the call passed approval.

See [the integration notes](../partner/COMPUTER-USE.md).
