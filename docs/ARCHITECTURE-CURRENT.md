# Arquitectura actual — SentinelOps AI 0.1.0

Este documento describe el código inspeccionado en `main` en la operación Release Candidate. No es una arquitectura objetivo ni una certificación de despliegue.

## Componentes y límites

| Componente | Implementación comprobada | Límite importante |
| --- | --- | --- |
| `apps/web` | Next.js 16.4.5, React 19; login, QA, investigación y proxies | No se realizó Browser E2E en esta operación |
| `apps/api` | Fastify 5.12.7, políticas de ruta, PostgreSQL, QA y RAG | La integración real depende de PostgreSQL y orquestador disponibles |
| `services/ai-orchestrator` | FastAPI/Python 3.13; embeddings, chat y AST Python acotado | Tests con dobles no prueban calidad de modelos locales |
| PostgreSQL + pgvector | Migraciones 001–010 y repositorios tipados | El esquema habitual no se inspeccionó ni migró aquí |
| GitHub QA import | REST público, URL canónica, límites y selección determinista | Máximo 30 archivos/768 KiB; no es análisis completo |

## Flujo QA

1. Next.js recibe peticiones en `apps/web/src/app/api/**` y reenvía cookie, Origin y CSRF a Fastify.
2. `auth-security.ts` exige política conocida, sesión y permiso de proyecto; las mutaciones validan Origin y CSRF.
3. `qa-analysis-job-routes.ts` valida URL e idempotency key, crea un job durable y el runner usa `github-repository-import.ts`.
4. El importador solicita metadatos, árbol y solo blobs seleccionados. Rechaza traversal, directorios excluidos y excesos de tamaño/tiempo. No ejecuta código externo.
5. `qa-analysis.ts` construye inventario, reglas estáticas y citas con SHA-256. `code-intelligence.ts` procesa JS/TS sin resolver imports contra el host. Python llega a `/code-intelligence/python` como texto acotado.
6. La memoria QA persiste metadatos de conversaciones, mensajes, análisis, hallazgos y referencias; no almacena cuerpos importados por defecto. Exige 009/010.
7. `qa-assistant.ts` puede responder determinísticamente desde el informe persistido. La generación local es opcional y no autoriza hechos fuera del índice.

## Seguridad aplicada

- Contraseñas con scrypt; tokens de sesión y CSRF como hashes.
- Cookies `HttpOnly`, `SameSite=Strict`, `Secure` y prefijo `__Host-` en producción.
- RBAC por workspace/proyecto y ocultación de recursos no autorizados.
- Rate limit de login persistido; tras proxy se debe validar la cadena de IP antes de confiar en `request.ip`.
- El AST Python usa `ast`/`tokenize`, solo contenido proporcionado, y límites de archivos, bytes, profundidad, símbolos y relaciones. No importa, compila ni evalúa código inspeccionado.

## Dependencias de IA y gates

- QA JS/TS: no requiere Ollama.
- QA Python: requiere FastAPI, pero no modelos de Ollama.
- Investigación/RAG: puede requerir `qwen3-embedding:0.6b` y un modelo de chat configurado. `/ready` revisa modelos; `/health` es liveness.

El resultado determinista puede incluir `evidence-first-deterministic-product-gate-v2`; la aceptación de incidentes y el Reliability Gate de INC-001 permanecen independientes. No se han verificado despliegue, MCP de protocolo, backups, recuperación ante desastres ni seguridad de infraestructura.
