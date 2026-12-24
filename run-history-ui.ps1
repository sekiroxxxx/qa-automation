param(
    [Parameter(Mandatory = $true)][string]$Pink,
    [Parameter(Mandatory = $true)][string]$Project,
    [int]$Port = 9222,
    [Parameter(Mandatory=$true)][string]$SuccessResult,
    [Parameter(Mandatory=$true)][string]$FailureResult,
    [string]$SuccessPlatform = 'web-desktop',
    [string]$FailurePlatform = 'taobao-mini-game',
    [string]$ResultsRoot = (Join-Path $PSScriptRoot 'results')
)

$ErrorActionPreference = 'Stop'
$entry = Join-Path $PSScriptRoot 'plugins/pink-build/dist/executor/history-cli.js'
if (-not (Test-Path -LiteralPath $entry)) {
    throw 'Build plugins/pink-build first. See plugins/pink-build/README.md.'
}
$nodeCommand = Get-Command node.exe -ErrorAction Stop
$runnerArguments = @($entry, '--pink', $Pink, '--project', $Project, '--port', $Port, '--success-result', $SuccessResult, '--failure-result', $FailureResult, '--success-platform', $SuccessPlatform, '--failure-platform', $FailurePlatform, '--results', $ResultsRoot)
& $nodeCommand.Source @runnerArguments
exit $LASTEXITCODE
