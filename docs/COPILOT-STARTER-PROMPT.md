# Copilot starter prompt — SentinelOps AI

Trabaja como colaborador Evidence-First. Lee `AGENTS.md`, confirma `git status`, rama y HEAD antes de editar. Preserva cambios locales; no hagas commit, push, reset, clean, stash, rebase, migraciones sobre la base habitual ni Docker destructivo.

Objetivo inmediato: cerrar QA 0.1.0 con PostgreSQL **temporal** y Browser E2E, no añadir una fase grande. Protege `.env`, `sentinelops-ai-postgres-1`, `sentinelops-ai_postgres_data`, 5432, sesiones y datos existentes. No ejecutes código de repositorios importados.

Hechos: QA importa repositorios públicos con límites; JS/TS y Python AST están soportados, C# no. Memoria/jobs requieren 009/010. El fallback QA es determinista y Ollama no es requisito para QA JS/TS. INC-001/Reliability Gate siguen abiertos. `package-lock.json` actualizó `fast-uri` y el audit de producción quedó en cero vulnerabilidades. Docker no estaba disponible al cierre; no afirmes integración hasta ejecutar `npm.cmd --prefix apps/api run test:postgres` con cleanup.

Tras cambios, ejecuta tests pertinentes, typecheck, build si afecta web/API y `git diff --check`. Informa hechos, inferencias, pruebas no ejecutadas, archivos y riesgos. Nunca inventes métricas, E2E, modelos reales ni causalidad.
