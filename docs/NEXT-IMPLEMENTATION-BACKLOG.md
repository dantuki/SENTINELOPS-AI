# Backlog de implementación verificable

| Prioridad | Objetivo | Área probable | Aceptación y pruebas | Riesgo |
| --- | --- | --- | --- | --- |
| Cerrado M4.2 | Browser E2E QA aislado | web, proxy, API temporal | PASS Chromium aislado: login→importación→informe→pregunta→fijar→recargar, rechazo seguro de generación y sin mezcla de proyectos | Fixture HTTP, no cobertura GitHub pública |
| P0 | Medición controlada de frío/caliente de chat | runner/orquestador | registrar latencia de `chat/warmup` y primera/segunda generación en entorno temporal, sin cuerpos ni credenciales | VRAM/contexto/modelo |
| P1 | Cobertura generativa sobre repositorio público | importador/QA assistant | una importación pública con revisión, selección, hashes, respuesta y citas verificables; separar cobertura del importador de calidad de respuesta | cuota GitHub/privacidad |
| P1 | Licencia elegida por propietario | raíz/README | licencia y metadatos coherentes | decisión legal |
| P1 | Reglas C# de alta precisión | servicio aislado/QA | controles negativos y revisión independiente de hallazgos; mantener C# como análisis sintáctico local | falsos positivos/recursos |
| P1 | Resolver advertencia `MODULE_TYPELESS_PACKAGE_JSON` | web package/tests | tests sin reparsing, build verde | semántica ESM |
| P2 | Timeout más fuerte para Python AST | `python_ast.py` | caso adversarial con límites y timeout | threads no cancelables |
| P2 | Evaluación autorizada de repos | import/harness | SHA, cuota, selección y límites reproducibles | privacidad/cuota |
| P2 | Revisar proxy deployment | auth/config | rate limit IP correcto detrás de proxy | topología externa |

No cambiar umbrales, ground truth ni autorización para cerrar un ítem.
