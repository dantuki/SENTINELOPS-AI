# Release Readiness Report — 0.1.0 local demo candidate

Fecha: 2026-12-02
Base auditada: `main` en `86e5e9291e4089cb984060c53f73dd1bbe59592f`

## Resultado

**PARTIAL — demostración local condicionada.** Las suites, builds y benchmark sintético pasan; QA requiere PostgreSQL con 001–010 y servicios locales disponibles. En esta operación Docker no era accesible, por lo que no se ejecutó integración PostgreSQL temporal ni Browser E2E. No se declara producción lista ni se aprueba el Reliability Gate de INC-001.

## Capacidades verificadas

| Área | Evidencia | Estado |
| --- | --- | --- |
| API | `npm.cmd test --workspace=@sentinelops/api`: 201/201 | Verificado por suite local |
| Web | `npm.cmd test --workspace=@sentinelops/web`: 23/23 | Verificado por suite local |
| Tipos/build | API y web typecheck/build con código 0, usando TypeScript 7.0.2 declarado | Verificado |
| Orquestador | 40/40 `pytest` | Verificado por tests; `.venv` no incluye pip, por tanto `pip check` no aplica |
| AST Python | Benchmark de fixtures con FastAPI temporal | Verificado para fixtures, no repos externos |
| Auth/RBAC/CSRF | Casos de API y contratos de ruta | Verificado por tests; no Browser E2E aquí |
| Memoria QA | Código y tests de contrato/persistencia | Requiere 009/010 en la base elegida |
| PostgreSQL temporal | No ejecutado: pipe Docker inaccesible | Bloqueado por infraestructura |
| Ollama | CLI 0.40.19 y modelos listados; sin generación | Inventario verificado, comportamiento no verificado |

## Seguridad

El audit inicial encontró una vulnerabilidad moderada transitiva en `fast-uri` bajo Fastify/Ajv. Se actualizó solo `package-lock.json`: 3.1.8→3.1.9 y 4.2.2→4.2.4. El `npm.cmd audit --omit=dev --json` posterior informó **0 vulnerabilidades** (87 dependencias de producción).

También se corrigieron los scripts de typecheck/build: el alias `typescript-compiler-api` publicaba un binario `tsc` 5.9.3 que sombreaba TypeScript 7.0.2. Los scripts ahora invocan explícitamente `node ../../node_modules/typescript/bin/tsc`; el runner vuelve a usar `--ignoreConfig`, opción requerida por TypeScript 7 cuando recibe archivos explícitos.

- `.gitignore` excluye `.env`, variantes, claves/certificados, entornos Python y artefactos comunes.
- El único archivo de entorno rastreado es `.env.example` con marcador no operativo.
- La búsqueda acotada de patrones de tokens, claves privadas y credenciales no encontró coincidencias en archivos rastreados. Es heurística; no es escaneo de todo el historial ni garantía absoluta.
- Las rutas QA aplican sesión, RBAC, Origin/CSRF, límites y transforman errores GitHub a mensajes públicos acotados.
- Riesgo residual: un timeout cooperativo no puede matar con seguridad un thread Python ya iniciado; límites de entrada reducen, no eliminan, consumo de CPU hostil.

## Benchmark y repositorios externos

`qa-code-intelligence-benchmark-v1` usó fixtures locales. Cada caso small/medium/large obtuvo 5 TP, 0 FP, 0 FN y precision/recall/F1 de 1.0 sobre cinco defectos seleccionados. Un sexto caso no seleccionado dejó cobertura `5/6 = 0.8333`; no se contó como FN del detector. Cinco citas fueron válidas por caso. Tiempos: 53.3 ms, 15.7 ms y 36.5 ms; memoria pico no medida. No extrapolar estas cifras a GitHub.

**UCC Management System Backend:** instantánea Git superficial y sin checkout en `e2cf3344fd6e41acf13a62ed5877d631714e404a`; no se ejecutó código. El árbol tiene 150 rutas: 111 C#, 0 JS/TS y 0 Python, con 4 README y 6 manifiestos/proyectos. 0.1.0 puede inventariar documentación/metadatos, pero no tiene parser ni reglas C#; no se afirma análisis de lógica, símbolos ni hallazgos C#.

**Nexus365 Replicador:** GitHub respondió `404 Not Found` al acceso público. Se trató como bloqueo de visibilidad/autorización: no se reintentó con credenciales ni se descargó contenido. Si contiene material confidencial, debe mantenerse privado y no usarse en demo pública sin autorización y procedimiento de secretos.

## Infraestructura, gates y acciones humanas

- Docker usó contexto `desktop-linux`, pero el pipe `dockerDesktopLinuxEngine` no estaba disponible. No se inició/reinició/eliminó nada; tampoco se confirmó en esta operación el estado de `sentinelops-ai-postgres-1`, `sentinelops-ai_postgres_data` o 5432.
- Ollama listó `qwen3-embedding:0.6b`, `qwen3.5:4b` y `qwen3:8b`. No se descargaron ni eliminaron modelos.
- Product Gate V2 determinista y Reliability Gate INC-001 son independientes; ninguno se ejecutó ni se aprueba aquí.

Acciones pendientes: recuperar Docker y autorizar `test:postgres`; comprobar read-only 009/010 en la base a demostrar; realizar Browser E2E temporal; elegir licencia; confirmar visibilidad y manejo autorizado de Nexus365 si se desea evaluar.

## Git y atribución

La rama auditada fue `main`; HEAD y `origin/main` coincidían al inicio. No hubo commit, push, borrado de ramas ni modificación de repositorios externos. GitHub informó cero PR abiertos y el endpoint público de contributors mostró solo `dantuki` (87 contribuciones). En el historial local no hay autor ni committer llamado Copilot, pero sí 10 commits con un tráiler `Co-authored-by` que menciona Copilot. Esa atribución histórica no debe reescribirse ni ocultarse; si una interfaz mostrara Copilot, puede derivar de esos tráilers o de caché/estadísticas de GitHub. Para prevenir nuevas atribuciones no intencionadas, revisar los trailers antes de commit y configurar explícitamente autor/committer en la estación de trabajo.
