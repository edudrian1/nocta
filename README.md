# Nocta

Cliente de Spotify para Windows hecho en Rust. Es una versión modificada de
[Rustify](https://github.com/Zyhloh/Rustify), de Zyhloh (licencia MIT, ver `LICENSE`).
No está afiliado a Spotify.

## Qué cambia respecto a Rustify

- Diseño nuevo: portada desenfocada de fondo, paneles translúcidos y color de los botones según la portada.
- Pantalla completa con la portada a un lado y la letra en grande al otro.
- Panel **Mezcla** (Ctrl+M): voz, instrumentos, bajo y percusión, en directo. La voz se separa con una red neuronal en la tarjeta gráfica (WebGPU).
- Botón **Actualizar** cuando hay una versión nueva.
- **Más bajos siempre**: refuerzo de graves que se guarda.
- Menos trabajo para el PC: portadas en memoria limitadas a 96 MB, sin redibujado continuo mientras suena música y sin refresco de la interfaz en la bandeja.

Los plugins y temas de Rustify siguen valiendo (`docs/PLUGINS.md`).

## Descargar

`NoctaSetup.exe` está en la página de [versiones](https://github.com/edudrian1/nocta/releases/latest).
Para publicar otra, basta con subir el número en `Cargo.toml`.

En un PC con Rust y Visual Studio Build Tools también sirve `build.bat`.

## Primer inicio

1. En https://developer.spotify.com/dashboard abre tu app y añade la Redirect URI `http://127.0.0.1:8898/login`.
2. Marca **Web API** y **Web Playback SDK** y guarda.
3. Pega el Client ID en Nocta e inicia sesión. Hace falta Spotify Premium.

## Créditos

- [Rustify](https://github.com/Zyhloh/Rustify), de Zyhloh.
- Modelo de separación UVR-MDX-NET 1, de [Ultimate Vocal Remover](https://github.com/Anjok07/ultimatevocalremovergui), convertido por [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx).
- [ONNX Runtime Web](https://github.com/microsoft/onnxruntime), de Microsoft (MIT).
