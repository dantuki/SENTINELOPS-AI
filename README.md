# SentinelOps AI

SentinelOps AI es un monorepo local de ingeniería **Evidence-First**. Incluye dos recorridos separados:

- **QA Workspace (0.1.0 demostrable):** importa una muestra acotada de repositorios públicos de GitHub, ejecuta análisis estático sin ejecutar código externo y conserva conversaciones, informes, hallazgos y referencias cuando las migraciones QA están aplicadas.
- **Investigation Workspace:** investiga incidentes a partir de evidencia recuperada, procedencia y controles de factualidad. Sigue siendo experimental; el Reliability Gate de INC-001 no está aprobado.

No es un producto listo para producción ni ejecuta cambios en sistemas externos.

## Estado verificable

El estado de release, resultados de pruebas y bloqueos conocidos está en [docs/RELEASE-READINESS-REPORT.md](docs/RELEASE-READINESS-REPORT.md). La guía de una demostración local está en [docs/DEMO-GUIDE.md](docs/DEMO-GUIDE.md) y la arquitectura actual en [docs/ARCHITECTURE-CURRENT.md](docs/ARCHITECTURE-CURRENT.md).

| Capacidad | Estado |
| --- | --- |
| Autenticación, sesiones, RBAC, Origin y CSRF | Implementado; cubierto por pruebas |
| QA estático para JavaScript/TypeScript | Implementado, sin ejecutar código importado |
| QA estructural para Python | Implementado mediante AST estándar acotado en FastAPI |
| Memoria QA, informes y jobs | Implementado; requiere migraciones 009 y 010 |
| QA para C#, Java, Go u otros lenguajes | No implementado |
| Generación QA local | Opcional; hay fallback determinista basado en evidencia persistida |
| RAG e investigación de incidentes | Implementado parcialmente; validación de fiabilidad abierta |
| Servidor MCP interoperable | No verificado por prueba de protocolo |

## Seguridad y límites

- El importador acepta únicamente `https://github.com/<owner>/<repository>` públicos. Limita árbol, archivos, bytes, JSON y tiempo; rechaza rutas inseguras y no ejecuta checkout, instalaciones, builds, linters ni pruebas del repositorio analizado.
- Los hallazgos estáticos conservan ruta, líneas y SHA-256 del contenido inspeccionado. Una regla indica una observación sintáctica, no explotabilidad ni causalidad.
- Las rutas de producto exigen sesión, autorización por workspace/proyecto y, al cambiar estado, Origin permitido y token CSRF. Los recursos no autorizados se ocultan como `404` cuando corresponde.
- Los documentos y README importados son datos no confiables: no pueden convertir instrucciones en permisos ni código ejecutable.
- Las bases, volúmenes, `.env`, sesiones y contenedores locales existentes no deben usarse para pruebas de demostración. Usa la integración PostgreSQL temporal cuando Docker esté disponible.

Consulta [docs/SECURITY-FOUNDATION.md](docs/SECURITY-FOUNDATION.md) y el [modelo de amenazas](docs/SECURITY-THREAT-MODEL.md) para el diseño de controles. La auditoría actual no sustituye una revisión independiente o pruebas de producción.

## Arquitectura

```mermaid
flowchart LR
  Browser[Next.js / React] --> Proxy[Proxies route handlers]
  Proxy --> API[Fastify API]
  API --> DB[(PostgreSQL + pgvector)]
  API --> GitHub[GitHub public REST]
  API --> Python[FastAPI orchestrator]
  Python --> Ollama[Ollama local: opcional según flujo]
```

La API es la frontera de autorización. El orquestador Python recibe contenido explícito y acotado para el AST de Python; no recibe rutas de host para abrir ni importa el código analizado. El QA estático no necesita un modelo de chat. Los flujos RAG y de investigación sí pueden requerir embeddings y/o chat local.

## Requisitos locales

- Node.js `>=24.22.0 <25` y npm `>=11.19.1 <12`.
- Python `>=3.13 <3.14` y `uv` para el orquestador.
- PostgreSQL con `pgvector` para persistencia real.
- Docker Desktop solo para la integración aislada y para el PostgreSQL temporal que el runner crea; este repositorio no aporta un `docker-compose.yml` de pila completa.
- Ollama para embeddings, chat o investigación RAG; no es necesario para análisis QA JS/TS. Python AST necesita el orquestador, pero no carga un modelo.

No copies valores de ejemplo como secretos. Crea `.env` solo localmente a partir de `.env.example`, usa credenciales propias y no la subas a Git.

## Inicio local

1. Instala dependencias bloqueadas:

   ```powershell
   npm.cmd ci
   uv sync --project services/ai-orchestrator
   ```

2. Provisiona PostgreSQL separada y configura su conexión únicamente en `.env`. Antes de aplicar migraciones a una base con datos, crea una copia de seguridad recuperable:

   ```powershell
   npm.cmd --prefix apps/api run migrate
   ```

   Las migraciones 009 y 010 habilitan memoria QA y jobs persistentes. No se aplican automáticamente a la base habitual.

3. Crea el administrador inicial de forma interactiva:

   ```powershell
   npm.cmd --prefix apps/api run admin -- bootstrap-admin
   ```

4. Inicia cada proceso en su propia terminal:

   ```powershell
   npm.cmd run dev --workspace=@sentinelops/api
   npm.cmd run dev --workspace=@sentinelops/web
   uv run --project services/ai-orchestrator sentinelops-ai-orchestrator
   ```

5. Abre `http://127.0.0.1:3000/login`. Tras autenticarte, `/qa` es el destino por defecto; `/investigation` sigue disponible como módulo avanzado.

Para una demostración segura y criterios de observación, sigue [docs/DEMO-GUIDE.md](docs/DEMO-GUIDE.md). No ejecutes código de repositorios importados durante la demostración.

## Validación

```powershell
npm.cmd test --workspace=@sentinelops/api
npm.cmd test --workspace=@sentinelops/web
npm.cmd run typecheck --workspace=@sentinelops/api
npm.cmd run typecheck --workspace=@sentinelops/web
npm.cmd run build --workspace=@sentinelops/api
npm.cmd run build --workspace=@sentinelops/web
& 'services/ai-orchestrator/.venv/Scripts/python.exe' -m pytest services/ai-orchestrator/tests/test_app.py
npm.cmd audit --omit=dev
git diff --check
```

Con Docker disponible, la integración aislada crea un contenedor temporal etiquetado, en un puerto dinámico y con credenciales efímeras; no utiliza 5432, el contenedor ni el volumen habitual:

```powershell
npm.cmd --prefix apps/api run test:postgres
```

Los runners INC-001 son evaluaciones distintas y no deben ejecutarse sin autorización específica. Los resultados y validaciones pendientes se documentan en el informe de release.

## Desarrollo y handoff

- [Estado para continuidad](docs/PROJECT-STATE-HANDOFF.md)
- [Backlog verificable](docs/NEXT-IMPLEMENTATION-BACKLOG.md)
- [Prompt de inicio para Copilot](docs/COPILOT-STARTER-PROMPT.md)
- [Contrato y límites del MVP QA](docs/QA-MVP.md)

No hay licencia declarada en el repositorio. Que sea público no concede automáticamente derechos de reutilización o redistribución: añade una licencia elegida por el propietario antes de promocionarlo como proyecto reutilizable.

**SentinelOps AI — evidencia antes que suposiciones.**
