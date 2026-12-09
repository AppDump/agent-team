# Claude Code "Stop" hook: reads the Scrum Master's spoken summary out loud.
# It only speaks the text after a line that starts with "Spoken summary:".
# Voice is off unless the file "voice.on" exists in the project's team folder (AGENT_TEAM_DIR).

try {
    $hookInput = [Console]::In.ReadToEnd() | ConvertFrom-Json
    if (-not $env:AGENT_TEAM_DIR -or -not (Test-Path (Join-Path $env:AGENT_TEAM_DIR "voice.on"))) { exit 0 }
    if (-not (Test-Path $hookInput.transcript_path)) { exit 0 }

    # Find the last assistant message that has text in it
    $lines = Get-Content $hookInput.transcript_path -Tail 200
    $text = $null
    for ($i = $lines.Count - 1; $i -ge 0 -and -not $text; $i--) {
        try { $entry = $lines[$i] | ConvertFrom-Json } catch { continue }
        if ($entry.type -ne "assistant") { continue }
        $parts = @($entry.message.content | Where-Object { $_.type -eq "text" } | ForEach-Object { $_.text })
        if ($parts.Count) { $text = $parts -join "`n" }
    }
    if (-not $text) { exit 0 }

    $m = [regex]::Match($text, '(?ims)^\**Spoken summary:?\**:?\s*(.+)$')
    if (-not $m.Success) { exit 0 }
    $say = ($m.Groups[1].Value -replace '[*_`#>|]', '' -replace '\s+', ' ').Trim()
    if (-not $say) { exit 0 }

    # Speak in a separate hidden process, so Claude Code isn't kept waiting
    $tmp = Join-Path $env:TEMP "ai-team-say.txt"
    Set-Content -Path $tmp -Value $say -Encoding UTF8
    $cmd = "Add-Type -AssemblyName System.Speech; " +
           "`$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; `$s.Rate = 1; " +
           "`$s.Speak((Get-Content -Raw -Encoding UTF8 '$tmp'))"
    Start-Process powershell -WindowStyle Hidden -ArgumentList "-NoProfile", "-Command", $cmd
} catch { }
exit 0
