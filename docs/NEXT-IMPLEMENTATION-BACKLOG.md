# Backlog de implementación verificable

| Prioridad | Objetivo | Área probable | Aceptación y pruebas | Riesgo |
| --- | --- | --- | --- | --- |
| P0 | Integración temporal PostgreSQL | runner/migraciones | `test:postgres` verifica 001–010, RBAC, memoria, jobs y cleanup sin tocar 5432 | Docker/cleanup |
| P0 | Browser E2E QA | web, proxy, API temporal | login→job→informe→pregunta→fijar→recargar sin mezcla de proyectos | cookies/CSRF |
| P1 | Licencia elegida por propietario | raíz/README | licencia y metadatos coherentes | decisión legal |
| P1 | Parser C# o no soporte explícito | servicio aislado/QA | símbolos/citas/límites/casos negativos o límite visible | falsos positivos/recursos |
| P1 | Resolver advertencia `MODULE_TYPELESS_PACKAGE_JSON` | web package/tests | tests sin reparsing, build verde | semántica ESM |
| P2 | Timeout más fuerte para Python AST | `python_ast.py` | caso adversarial con límites y timeout | threads no cancelables |
| P2 | Evaluación autorizada de repos | import/harness | SHA, cuota, selección y límites reproducibles | privacidad/cuota |
| P2 | Revisar proxy deployment | auth/config | rate limit IP correcto detrás de proxy | topología externa |

No cambiar umbrales, ground truth ni autorización para cerrar un ítem.
