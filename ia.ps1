# Descarga los archivos de la separacion de voz y comprueba que son los correctos.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ort = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist'
$files = @(
  @('voz.onnx', 'https://raw.githubusercontent.com/edudrian1/nocta/02743877a0497b7c4ce687055a66c07fe434b0c9/voz.onnx', '1a7362303a859998027f25195e9482c55e352252bd8111a31445b299b119cb5d'),
  @('ort.webgpu.min.js', "$ort/ort.webgpu.min.js", '03f4423bd12fdbf5eb4ffcf6c1a3c471c760e10c2a1533f1ca64f5a7619c7731'),
  @('ort-wasm-simd-threaded.asyncify.mjs', "$ort/ort-wasm-simd-threaded.asyncify.mjs", '59cf781530e1a16df2a291d78798e3ec1152467edaec402d6f9599d85047c302'),
  @('ort-wasm-simd-threaded.asyncify.wasm', "$ort/ort-wasm-simd-threaded.asyncify.wasm", 'ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec')
)
New-Item -ItemType Directory -Force "$PSScriptRoot/ia" | Out-Null
foreach ($f in $files) {
  $path = "$PSScriptRoot/ia/$($f[0])"
  foreach ($try in 1..6) {
    if (Test-Path $path) { break }
    try { Invoke-WebRequest $f[1] -OutFile $path } catch { if ($try -eq 6) { throw }; Start-Sleep 10 }
  }
  if ((Get-FileHash $path -Algorithm SHA256).Hash -ne $f[2]) { Remove-Item $path; throw "$($f[0]) no coincide con el original" }
}
