param(
  [switch]$List,
  [int]$TimeoutSeconds = 8,
  [string]$Culture = "zh-CN",
  [string]$WavPath = ""
)

$ErrorActionPreference = "Stop"
try {
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
} catch {}

function Emit($value) {
  $value | ConvertTo-Json -Compress -Depth 6
}

try {
  Add-Type -AssemblyName System.Speech
  $all = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()

  if ($List) {
    $items = @()
    foreach ($item in $all) {
      $items += @{ culture = $item.Culture.Name; name = $item.Name }
    }
    Emit (@{ ok = $true; recognizers = $items })
    exit 0
  }

  $info = $all | Where-Object { $_.Culture.Name -eq $Culture } | Select-Object -First 1
  if (-not $info) {
    Emit (@{ ok = $false; error = "no-recognizer"; culture = $Culture })
    exit 0
  }

  $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine $info
  try {
    $engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
    if ($WavPath) {
      $engine.SetInputToWaveFile($WavPath)
    } else {
      $engine.SetInputToDefaultAudioDevice()
    }
    $seconds = [Math]::Max(3, [Math]::Min(20, $TimeoutSeconds))
    $result = $engine.Recognize([TimeSpan]::FromSeconds($seconds))
    if ($result -and $result.Text) {
      Emit (@{ ok = $true; text = $result.Text; confidence = [double]$result.Confidence; culture = $Culture })
    } else {
      Emit (@{ ok = $false; error = "no-speech"; culture = $Culture })
    }
  } finally {
    try { $engine.Dispose() } catch {}
  }
} catch {
  Emit (@{ ok = $false; error = $_.Exception.Message })
}
