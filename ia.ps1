# Descarga los archivos de la separacion de voz y comprueba que son los correctos.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ort = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist'
$files = @(
  @('voz.onnx', 'https://github.com/k2-fsa/sherpa-onnx/releases/download/source-separation-models/UVR_MDXNET_1_9703.onnx', '1edd6f6891afd845cdc5b325d008075007ccffa6965861ae88411396d60fcc03'),
  @('ort.webgpu.min.js', "$ort/ort.webgpu.min.js", '03f4423bd12fdbf5eb4ffcf6c1a3c471c760e10c2a1533f1ca64f5a7619c7731'),
  @('ort-wasm-simd-threaded.asyncify.mjs', "$ort/ort-wasm-simd-threaded.asyncify.mjs", '59cf781530e1a16df2a291d78798e3ec1152467edaec402d6f9599d85047c302'),
  @('ort-wasm-simd-threaded.asyncify.wasm', "$ort/ort-wasm-simd-threaded.asyncify.wasm", 'ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec')
)
New-Item -ItemType Directory -Force "$PSScriptRoot/ia" | Out-Null
foreach ($f in $files) {
  $path = "$PSScriptRoot/ia/$($f[0])"
  if (-not (Test-Path $path)) { Invoke-WebRequest $f[1] -OutFile $path }
  if ((Get-FileHash $path -Algorithm SHA256).Hash -ne $f[2]) { Remove-Item $path; throw "$($f[0]) no coincide con el original" }
}
