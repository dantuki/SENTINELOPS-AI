# Active Development Checkpoint

Fecha: 2026-12-02
Base: `main` en `dd38cc9db2c5459bdefd8bcd35c7cc6bd18b4214`

## Bloque completado: C# Roslyn integrado de forma local

Implementado:

- `services/csharp-code-intelligence` es un ejecutable .NET 8 propio que usa `Microsoft.CodeAnalysis.CSharp` exclusivamente para parsing sintáctico. Recibe JSON por stdin y devuelve JSON por stdout; no abre rutas del repositorio importado, no restaura/build/testea proyectos externos ni ejecuta su contenido.
- El cliente Node valida la identidad SHA-256 antes y después del proceso; Roslyn valida su formato, ruta lógica, extensión, número de archivos y tamaños individual/total. Ambos imponen timeouts, salida acotada y límites de símbolos/relaciones.
- La dependencia Roslyn está fijada y bloqueada en `services/csharp-code-intelligence/packages.lock.json`.
- Roslyn extrae namespaces, tipos, métodos, constructores, propiedades, campos, eventos, delegates, parámetros, modificadores, accesibilidad declarada, async, genéricos, atributos, `using`, herencia/interfaces, usos de tipos, invocaciones, estructuras de control y diagnósticos sintácticos.
- La complejidad se documenta como base 1 más decisiones sintácticas, `case` no default y `&&`, `||` o `??`. No representa análisis semántico, enlace interarchivo, flujo de datos ni comportamiento de ejecución.
- El importador ahora selecciona `.cs`, `.csproj`, `.sln`, `.slnx`, `.props`, `.targets`, `Directory.Build.props`, `Directory.Packages.props` y `global.json` dentro de presupuestos aún acotados. Añade detección declarativa de manifiestos .NET y estructura C#.
- QA Code Intelligence v3 une las métricas C# al informe. Si el ensamblado no está disponible, marca el archivo C# como `unavailable` sin inventar métricas y mantiene JS/TS/Python funcionando.
- El informe/persistencia JSONB conserva un índice compacto de nombres, tipos, ubicaciones, hashes, relaciones y manifiestos; nunca cuerpos, extractos, tokens ni contenido ejecutable del repositorio.
- El asistente determinista puede responder desde ese índice sobre controladores, servicios, relaciones, complejidad y posibles prioridades de pruebas, explicitando siempre que las relaciones son sintácticas y la selección es parcial.
- La UI muestra disponibilidad C#, métricas y una lista compacta de símbolos C# del informe actual o persistido.

Reglas C# actuales, pequeñas y deliberadamente conservadoras:

1. Error de sintaxis Roslyn.
2. Complejidad ciclomática >= 10.
3. Método/constructor de 80+ líneas como métrica de mantenibilidad.
4. Cadena interpolada en el constructor `SqlCommand` como candidato de revisión, no vulnerabilidad demostrada.
5. `Process.Start` cuyo primer argumento no es literal como candidato de revisión, sin afirmar control del atacante.

## Validaciones de este bloque

- `dotnet build services/csharp-code-intelligence/SentinelOps.CSharpAnalyzer.csproj --configuration Release`: PASS, 0 warnings / 0 errors.
- `dotnet run --project services/csharp-code-intelligence/tests/SentinelOps.CSharpAnalyzer.Tests.csproj --configuration Release`: PASS.
- `npm.cmd run typecheck --workspace=@sentinelops/api`: PASS.
- `npm.cmd run typecheck --workspace=@sentinelops/web`: PASS.
- `npm.cmd test --workspace=@sentinelops/api`: PASS, 203 pruebas.
- `npm.cmd test --workspace=@sentinelops/web`: PASS, 23 pruebas.
- `npm.cmd --prefix apps/api run benchmark:csharp-code-intelligence -- --output=../../reports/csharp-roslyn-benchmark`: PASS sobre fixtures sintéticos locales. Small/medium/large: 5 TP, 0 FP, 0 FN; precision/recall/F1 1.0 sobre cinco casos seleccionados; cobertura de selección 5/6 (0.8333) porque un sexto caso se excluye deliberadamente. Memoria pico no medida.

Los reportes de benchmark son artefactos ignorados bajo `reports/csharp-roslyn-benchmark`; no son una evaluación de repositorios públicos ni una garantía de precisión general.

## Integración y muestra real UCC

- `npm.cmd --prefix apps/api run test:postgres` pasó con un PostgreSQL temporal: aplicó 001–010 dos veces de manera idempotente, ejecutó aislamiento de proyectos/RBAC y añadió la prueba autenticada C# `importar → Roslyn → persistir → recargar → preguntar por controlador`. El cleanup posterior no dejó recursos `sentinelops-postgres-integration-*` y PostgreSQL habitual continuó healthy en `127.0.0.1:5432` con `sentinelops-ai_postgres_data` intacto.
- Se efectuó una importación pública de solo lectura de `https://github.com/dantuki/ucc-management-system-backend` en `e2cf3344fd6e41acf13a62ed5877d631714e404a`. Inventarió 150 rutas y seleccionó 24: 6 manifiestos, 4 documentos, 12 fuentes, 1 configuración y 1 prueba. La primera ejecución del pipeline produjo 10 archivos C# parsed, 42 símbolos, 361 relaciones y cero hallazgos en la muestra; los 2 archivos restantes quedaron `unavailable` por normalización Unicode entre Node y .NET.
- La causa fue corregida: Node calcula y vuelve a validar SHA-256 al unir la respuesta; Roslyn recibe ese hash como identidad opaca de formato validado, para no recalcularlo con un decodificador Unicode distinto. Las dos rutas previamente bloqueadas fueron procesadas directamente por Roslyn tras el cambio, con símbolos y relaciones. Los diagnósticos observados en esa comprobación manual no se atribuyen al repositorio porque el transporte PowerShell no reproduce el decodificador Node; no se registran como hallazgos UCC.
- El reporte inicial, sin cuerpos de código, se conserva como artefacto ignorado en `reports/ucc-csharp-evaluation`. No se recomputó una segunda muestra completa de UCC porque la cuota pública restante no era suficiente para reproducir la selección entera de forma responsable.

## Próximo bloque

1. Cuando la cuota GitHub esté disponible, repetir una sola importación UCC completa con el pipeline corregido y reemplazar el reporte de muestra, registrando la cobertura exacta.
2. Si se requiere validación visual, levantar un stack temporal y recorrer la pantalla QA; no se ha hecho Browser E2E en este bloque.
3. Preparar empaquetado/despliegue del ensamblado Release junto con la API. El build API no exige .NET para que JS/TS/Python continúen funcionando; el comando explícito es `npm.cmd --prefix apps/api run build:csharp-analyzer`.
4. No aplicar migraciones a PostgreSQL habitual ni tocar `.env`, `sentinelops-ai-postgres-1`, `sentinelops-ai_postgres_data` ni el puerto 5432.

## Bloque en curso: QA local con evidencia estructural y Ollama

Base de este bloque: `main` en `bcf5f586cd38e1f77b90560814856dfc89b06be1`. Los cambios están sin publicar.

Implementado:

- `qa-assistant-context.ts` construye un contexto acotado, sin cuerpos de código, desde un único análisis, proyecto y revisión autorizados. Selecciona hallazgos, símbolos, relaciones, métricas, manifiestos, afirmaciones de documentación y archivos inspeccionados; conserva tipo, identidad, ubicación, hashes y commit cuando se retuvieron.
- Las respuestas deterministas y las generativas pueden citar cualquiera de esas fuentes verificadas. El servidor acepta únicamente IDs acuñados por el Context Builder para ese análisis; IDs inexistentes, de otro alcance o JSON inválido se rechazan y se conserva el fallback determinista.
- El adaptador local sigue siendo explícitamente opcional (`QA_ASSISTANT_GENERATION_ENABLED=true`). Envía al orquestador un contrato JSON limitado a 700 tokens y 30 segundos, no llama a `/ready`, y no bloquea QA si Ollama no está disponible. La UI distingue explicación local usada, no disponible o rechazada sin convertir una interpretación en hecho verificado.
- La respuesta asistente se guarda con metadatos estructurados de modo/generación/citas. La migración aditiva `011_add_qa_assistant_response_metadata.sql` añade únicamente `assistant_metadata JSONB` y una restricción de objeto. El readiness de memoria exige ambas piezas sin migrar por su cuenta; por ello una base con 009/010 pero sin 011 informa indisponibilidad honestamente.

Validaciones comprobadas:

- `npm.cmd test --workspace=@sentinelops/api`: PASS, 207 pruebas.
- `npm.cmd test --workspace=@sentinelops/web`: PASS, 23 pruebas.
- Typechecks y builds de API y web: PASS.
- `pytest services/ai-orchestrator/tests/test_app.py`: PASS, 40 pruebas.
- Fixtures Roslyn: PASS.
- `npm.cmd --prefix apps/api run test:postgres`: PASS previamente con PostgreSQL temporal; aplicó 001–011 y volvió a ejecutar las migraciones de forma idempotente. No usó PostgreSQL habitual.
- Ollama se comprobó mediante su API local: `qwen3.5:4b`, `qwen3:8b` y `qwen3-embedding:0.6b` estaban instalados. Una llamada fría de chat a través de FastAPI agotó el límite de 90 s mientras el modelo se cargaba; una llamada posterior fue correcta. El smoke del adaptador API→FastAPI→Ollama usó `qwen3.5:4b`, devolvió una explicación JSON validada en 6.64 s y cuatro citas estructurales ya autorizadas. No se enviaron cuerpos de código ni se usaron proveedores remotos.

Límites actuales:

- La salida del relevo que ejecutó el recorrido PostgreSQL con generación real fue truncada por el entorno de herramientas. No usar esa salida como prueba independiente de un HTTP E2E generativo completo, aunque no quedaron contenedores temporales y el PostgreSQL habitual siguió `running/healthy` en 5432.
- Browser E2E no se hizo en este bloque; las validaciones de conversación persistida y UI son HTTP/contrato y pruebas automatizadas. La reevaluación UCC completa sigue pendiente de cuota GitHub.
- No se ejecutó Product Gate V2 ni Reliability Gate; ambos permanecen fuera del alcance de QA local.

## Límites y estado final del bloque

- Generación local/Ollama no se invocó; la asistencia C# es determinista y se limita al índice persistido.
- La evaluación UCC es una muestra real, no un análisis completo ni una afirmación de ausencia de defectos.
- Ningún Product Gate V2 ni Reliability Gate se ejecutó o se declara aprobado.
