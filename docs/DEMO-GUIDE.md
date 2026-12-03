# Guía de demostración local segura

## Antes de empezar

1. No uses PostgreSQL, volumen, sesiones ni `.env` habituales para validar una demo.
2. Comprueba que la base elegida tiene 001–010; 009/010 habilitan memoria y jobs QA.
3. En desarrollo aislado usa `NODE_ENV=development`, un `APP_ORIGIN` loopback y `SESSION_COOKIE_SECURE=false`. Producción exige origen HTTPS canónico y cookies seguras.
4. Arranca API y web. Arranca el orquestador solo si demostrarás AST Python, embeddings o investigación. QA JS/TS no requiere chat Ollama.

## Recorrido QA

1. Abre `/login`, autentícate y confirma que `/qa` es el destino por defecto.
2. Selecciona workspace y proyecto de prueba autorizado.
3. Crea una conversación y solicita análisis de un repositorio público pequeño y autorizado.
4. Observa el job: debe comunicar etapas o un error público acotado, no fingir que analizó archivos no seleccionados.
5. Comprueba inventario, archivos inspeccionados, referencias de hallazgos (ruta, línea, hash), limitaciones y `testExecution: not_executed`.
6. Pregunta sobre un informe terminado; el fallback debe usar datos persistidos o expresar falta de evidencia.
7. Fija la conversación, recarga y comprueba historial, mensajes e informe.
8. Cambia de proyecto: el historial anterior no debe aparecer. Una sesión sin permiso no debe recibir datos de otro proyecto.

## Validación visual reproducible con fixture

Para una demostración automatizada sin tocar 5432, `.env`, sesiones o datos habituales:

```powershell
npm.cmd --prefix apps/api run test:qa-browser-e2e
```

El comando usa Chromium, PostgreSQL/FastAPI/Fastify/Next temporales y un fixture HTTP de GitHub claramente identificado. Deja el informe JSON y un log saneado en `%LOCALAPPDATA%\Temp\sentinelops-qa-browser-e2e`; no contiene contraseñas, cookies, prompts ni respuestas completas. Un resultado `generation: rejected` significa que Ollama respondió pero el contrato de referencias lo rechazó y la UI preservó el fallback determinista; no es un resultado generativo aceptado.

## Qué no afirmar

- Un hallazgo estático no demuestra vulnerabilidad explotable.
- Una muestra de archivos no es análisis completo.
- Una respuesta generativa no confirma causalidad.
- Un benchmark de fixtures no mide precisión en GitHub.
- Esta demo no aprueba INC-001, Reliability Gate ni producción.

## Errores operativos útiles

| Síntoma | Verificación segura |
| --- | --- |
| Memoria QA no preparada | Comprueba read-only 009/010 en la base elegida; no migres la habitual sin autorización |
| Importación no disponible | Comprueba Fastify, proxy, URL pública y cuota GitHub |
| Python AST no disponible | Comprueba `/health` del orquestador y autenticación API↔servicio |
| Chat/embeddings no disponibles | Comprueba `/ready` y Ollama; no ocultes 503 como éxito |

Ejecuta las pruebas de [README](../README.md#validación). Con Docker disponible usa `npm.cmd --prefix apps/api run test:postgres` para migraciones, aislamiento y cleanup temporales. Si Docker falla, regístralo: no sustituyas esta prueba por la base habitual.
