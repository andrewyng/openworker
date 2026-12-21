param(
    [Parameter(Mandatory)]
    [string]$Path
)
$ErrorActionPreference = "Stop"

& $env:OPENWORKER_SIGNTOOL sign /fd SHA256 /tr http://timestamp.acs.microsoft.com /td SHA256 `
    /dlib $env:OPENWORKER_SIGNING_DLIB /dmdf $env:OPENWORKER_SIGNING_METADATA $Path
if ($LASTEXITCODE -ne 0) { throw "Authenticode signing failed for $Path (exit $LASTEXITCODE)." }

& $env:OPENWORKER_SIGNTOOL verify /pa /tw $Path
if ($LASTEXITCODE -ne 0) { throw "Authenticode or timestamp verification failed for $Path (exit $LASTEXITCODE)." }
