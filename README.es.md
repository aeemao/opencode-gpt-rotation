![opencode-gpt-rotation](assets/rotation.svg)

[English](README.md) · [Русский](README.ru.md) · **Español** · [简体中文](README.zh-CN.md)

# opencode-gpt-rotation

Plugin de OpenCode V2: cuando OpenAI devuelve un error explícito de límite de ChatGPT agotado, cambia el perfil OAuth de OpenAI activo global por el siguiente y hace un único intento de mejor esfuerzo por continuar el trabajo interrumpido.

OpenCode V2 · [MIT](LICENSE)

**Enlaces rápidos:** [Inicio rápido](#quick-start) · [Uso](#usage) · [Estadísticas](#stats) · [Diagnóstico](#troubleshooting) · [FAQ](#faq)

Repositorio: <https://github.com/aeemao/opencode-gpt-rotation>

<a id="quick-start"></a>

## Inicio rápido

Requisitos:

- OpenCode V2 (aplicación de escritorio con servidor local, o CLI).
- Dos o más perfiles OAuth de OpenAI ya conectados.

> [!WARNING]
> **Si antes tenías `openai-oauth-rotation`, actualiza primero y luego instala.** No mantengas las dos versiones en `~/.config/opencode/plugins/`: comparten claves de bloqueo internas, no se aíslan entre sí y se activarán dos veces ante el mismo error de límite. El orden de los pasos está en [Actualización desde openai-oauth-rotation](#upgrade).

```bash
git clone https://github.com/aeemao/opencode-gpt-rotation.git
mkdir -p ~/.config/opencode/plugins
cp -R opencode-gpt-rotation/plugins/opencode-gpt-rotation ~/.config/opencode/plugins/
```

Solo hay que instalar el subdirectorio `plugins/opencode-gpt-rotation`: el resto del repositorio son fuentes, pruebas y documentación. No hace falta escribir en `opencode.json`; los plugins globales de `~/.config/opencode/plugins/` se cargan automáticamente.

Si OpenCode ya está en ejecución, normalmente recarga los plugins por sí mismo. Si no ha ocurrido, ejecuta `/reload` en OpenCode. No hace falta reiniciar la aplicación.

<a id="upgrade"></a>

## Actualización desde openai-oauth-rotation

La regla es una sola: no debe quedar ninguna copia de la versión antigua en el directorio de plugins.

1. Localiza el plugin antiguo por su identificador, no por el nombre del directorio. La versión antigua declara `id: 'openai-oauth-rotation'`; esta declara `id: 'opencode-gpt-rotation'`; un directorio renombrado a mano sigue siendo la versión antigua.

```bash
grep -rl "id: 'openai-oauth-rotation'" ~/.config/opencode/plugins
```

2. Saca el directorio encontrado del descubrimiento: muévelo fuera de `~/.config/opencode/plugins/`:

```bash
mkdir -p ~/Desktop/opencode-plugins-old
mv ~/.config/opencode/plugins/openai-oauth-rotation ~/Desktop/opencode-plugins-old/
```

Si en el paso 1 apareció otra ruta, sustitúyela en `mv`.

3. Instala la versión nueva y comprueba que la antigua ya no está en el descubrimiento:

```bash
cp -R opencode-gpt-rotation/plugins/opencode-gpt-rotation ~/.config/opencode/plugins/
grep -rl "id: 'openai-oauth-rotation'" ~/.config/opencode/plugins
```

El segundo `grep` no debe mostrar nada. Después, `/reload`. El directorio `~/Library/Logs/OpenCodeRotation/` es común a ambas versiones: el registro y las estadísticas se conservan y los números de perfil no cambian.

<a id="usage"></a>

## Uso

Ante un error explícito de límite, el plugin:

1. determina el perfil en el que se produjo el fallo y confirma que sigue activo;
2. elige el siguiente perfil apto en orden circular después del actual, omitiendo los perfiles ya agotados en esta cadena;
3. fija la elección, activa el perfil y verifica que el activo sea exactamente ese;
4. escribe la confirmación en el registro e inicia el intento de continuar el trabajo.

Solo reacciona para el proveedor `openai`, y solo ante una cuota agotada o un fallo de cuenta confirmado: los tipos de cuota `provider.chatgpt-limit` y `provider.chatgpt-workspace-limit`, o un error `provider.auth` que traiga un `needs_auth` anidado reciente correspondiente a ese mismo perfil, o cuyo `code`/`error.code` del JSON de `response.body` sea exactamente `subscription_sharing_invalid_user` o `chatpass_v2_invalid_authorization_context`. Un 429 genérico, un bloqueo geográfico, un fallo de red o un 5xx no son límite agotado y no provocan conmutación. El cambio se hace con la API habitual de activación de un perfil ya conectado: no se leen tokens y no hace falta volver a iniciar sesión.

El orden de recorrido lo determinan los números permanentes de perfil del panel: los perfiles van en orden ascendente de número, en círculo, empezando estrictamente después del actual, de modo que cada perfil conserva su lugar con independencia del orden en que OpenCode devolvió la lista de conexiones. Los perfiles cuyo número aún no se conoce van después de los numerados, en el orden de los códigos de sus identificadores. Si los números no están disponibles o la proyección es incorrecta (tamaño equivocado, repetido, no entero), se descarta el orden completo y el recorrido usa ese mismo orden determinista de identificadores. El orden se calcula una vez por conmutación, no hay aleatoriedad y el perfil actual nunca se vuelve a elegir.

Cada perfil se prueba como máximo una vez por cadena secuencial de fallos. Cuando se completa una vuelta sin ningún perfil apto, la cadena se detiene y ese agotamiento se cuenta una sola vez, sin repetir la vuelta. Cuando no quedan perfiles aptos en la cadena, la conmutación se detiene. La memoria de la cadena se reinicia tras un paso correcto confirmado en el perfil actual, tras un cambio manual de perfil y 120 segundos después de la última conmutación; a partir de ahí todos los perfiles aptos vuelven a estar disponibles. El intervalo mínimo entre conmutaciones es de 60 segundos; se hace una excepción para un error en el perfil que acaba de confirmarse tras la conmutación, porque de lo contrario la cadena no podría continuar.

Los identificadores duplicados en la lista de conexiones y una respuesta de la API incompleta o incomprensible se interpretan como «no se puede conmutar»: el plugin prefiere no cambiar el perfil antes que elegir el equivocado.

Ejemplo de una cadena con los tiempos mínimos descritos arriba:

```text
t+0       provider.chatgpt-limit en #1
t+0       #2 activado y verificado
t+0,5 s   continuación encolada (una sola vez)
t+5 s     fin de la ventana de continuación
t+60 s    siguiente conmutación permitida
t+120 s   memoria de la cadena reiniciada
```

### Recuperación de la sesión y reanudación del goal

La continuación solo se ejecuta en la sesión raíz sin fork, con el mismo agente y el mismo modelo, y solo si el último mensaje es exactamente esa respuesta del asistente que falló con el error y justo antes está el mensaje original del usuario.

1. Primero se comprueba el goal. Si se pausó precisamente por este fallo (motivo `The session failed: …` o `The goal stopped after an error`), se llama a `/goal resume`.
2. En caso contrario, no antes de 500 ms después del fallo y antes de que transcurran 5 segundos, se envía a la cola un único mensaje visible: «Продолжи незавершённый ответ в рамках исходного запроса. Не повторяй уже выполненные действия.» (en español: continúa la respuesta sin terminar dentro de la solicitud original y no repitas las acciones ya realizadas).

El intento es único: se registra antes del envío y no hay reintentos ni ruta alternativa si el envío falla. La espera se cancela con una entrada nueva o nueva actividad en la sesión, con un cambio de perfil y al cumplirse 5 segundos. Es una recuperación de mejor esfuerzo: la solicitud original no se reinicia y no hay garantía de que las herramientas ya ejecutadas no se ejecuten otra vez; el modelo puede repetir una acción, así que conviene revisar el resultado.

### Desinstalación

```bash
rm -rf ~/.config/opencode/plugins/opencode-gpt-rotation
```

Después, `/reload`. Los archivos de `~/Library/Logs/OpenCodeRotation/` se conservan; puedes borrarlos a mano.

<a id="configuration"></a>

## Configuración

La rotación no necesita configuración: basta con el directorio `plugins/opencode-gpt-rotation` en `~/.config/opencode/plugins/`; si el plugin no se carga, ejecuta `/reload`. El plugin no modifica `opencode.json` ni otros archivos de OpenCode, y `/reload` recarga los plugins sin reiniciar la aplicación.

La única excepción es el panel, que se habilita por entorno y no por `opencode.json`: exige `OPENAI_OAUTH_PATCHES=1` y `OPENAI_OAUTH_DASHBOARD=1` definidas literalmente antes de que arranque el servidor de OpenCode. Si falta una de las dos, el panel no existe; la rotación sigue funcionando igual.

Los perfiles deben estar conectados mediante OAuth. Los perfiles con clave de API, con error de inicio de sesión y los que requieren volver a iniciar sesión no participan en la rotación.

El plugin se apoya en API y eventos internos de OpenCode V2, por lo que no se garantiza su comportamiento en otras versiones.

Efectos globales del perfil:

- La conmutación cambia el perfil activo global de OpenAI: el nuevo perfil también actúa en otras sesiones, incluidas las que ya están abiertas.
- Un cambio manual de perfil por parte del usuario reinicia la cadena y se contabiliza en las estadísticas como conmutación manual.

<a id="stats"></a>

## Estadísticas y registro

Los archivos viven en `~/Library/Logs/OpenCodeRotation/` y no aparecen a la vez:

| Archivo | Contenido | Cuándo aparece |
| --- | --- | --- |
| `usage.json` | Estadísticas locales | En el primer arranque del plugin |
| `usage.html` | Panel HTML, se relee cada 10 segundos | Se crea junto a `usage.json` |
| `dashboard-launch.html` | Página de lanzamiento del panel, marcador permanente: el mismo archivo se regenera en cada arranque del servidor y se relee cada 2 segundos | Solo con el panel habilitado; en cada arranque |
| `error-history.json` | Hasta 100 errores y agotamientos, saneados y sin datos privados | Se escribe en cada error, haya panel o no |
| `rotation.log` | Conmutaciones confirmadas y motivos por los que se descartó una | Con el primer evento registrado |
| `rotation.log.1` | Registro anterior | Al superar 256 KiB |

`usage.html` está en inglés y `usage.ru.html` en ruso; ambas son informes estáticos sin scripts, y sus enlaces de idioma solo cambian de informe, no son controles globales.

Antes de la primera conmutación o del primer rechazo, `rotation.log` puede no existir; es normal.

```bash
open ~/Library/Logs/OpenCodeRotation/usage.html
tail -n 20 ~/Library/Logs/OpenCodeRotation/rotation.log
```

Ejemplos de líneas:

```text
2026-01-01T10:00:00.000Z quota activated from=#1 to=#2 verified=#2
2026-01-01T10:00:30.000Z quota suppressed reason=cooldown
```

`reason=` acepta los valores de resultado de la rotación y de motivo del rechazo: `cooldown`, `busy`, `stale`, `unavailable`, `failed`, `ignored`, `retired`, `quarantine`, `ambiguous`, `unmatched*`. La línea contiene solo la hora, la palabra del resultado y los números de perfil.

El panel muestra:

| Elemento | Qué indica |
| --- | --- |
| Perfil activo | Qué perfil actúa ahora mismo |
| Solicitudes y errores | Recuento acumulado |
| Cobertura de tokens | Sobre cuántas solicitudes hay datos de tokens |
| Historial de conmutaciones | Conmutaciones automáticas y manuales |
| Solicitudes no atribuidas | Peticiones que no se pudieron asociar a ningún perfil |

Las estadísticas son una estimación a partir de eventos de OpenCode, no datos de facturación de OpenAI.

### Panel

Con `OPENAI_OAUTH_PATCHES=1` y `OPENAI_OAUTH_DASHBOARD=1` definidas literalmente antes de que arranque el servidor, el plugin sirve un panel en `localhost`:

- Cabecera con el estado de la rotación; el tema oscuro sigue automáticamente al tema del sistema.
- Todos los perfiles conectados, con etiquetas saneadas y su número `#N`.
- Historial de eventos paginado, 10 eventos por página.
- Se relee cada 2 segundos; `usage.html` estático se relee cada 10 segundos.
- `error-history.json` conserva los 100 últimos errores, para consultar el motivo de uno concreto.
- Permite el cambio manual de perfil y, opcionalmente, una única recuperación apta del chat o del goal, con las mismas condiciones descritas en Uso.
- Interfaz en inglés por defecto, con un selector de idioma EN/RU.
- Interruptor «Automatically switch profiles» (cambiar perfiles automáticamente).

El idioma y el interruptor se guardan juntos en `preferences.json`, privado, con la forma `{"language":"en"|"ru","automaticTraversal":true|false}`; por defecto `en` y `true`. Un almacenamiento inválido o inseguro falla cerrado: la automatización no se ejecuta.

Las rutas autenticadas son `POST /preferences`, con un solo campo por petición (`language` o `automaticTraversal`), y `POST /next` con `{revision, resume}`. Usan las mismas protecciones de loopback, bearer y `Origin`, no renuevan la sesión y las preferencias no cambian el perfil.

Con «Automatically switch profiles» en OFF se suprime la rotación autónoma ante fallos elegibles de cuota y de `provider.auth` confirmados, pero la interrupción se registra y se conserva una única interrupción reanudable. La selección manual de perfil sigue disponible.

«Next working profile»: sin `resume`, activa el siguiente perfil OAuth apto en orden circular sin enviar ninguna prueba, y el panel muestra que la cuota no está verificada. `resume: true` solo se acepta con una interrupción única vigente: activa el perfil y reanuda, y solo los fallos confirmados posteriores atribuibles a esa continuación avanzan el recorrido, dentro de la ventana original y del conjunto inicial congelado, con cada perfil una sola vez. Un éxito, una denegación, un agotamiento, una entrada nueva, un cambio no relacionado, un cambio de modo o de propietario cancelan la continuación. El modo automático nunca se reactiva.

Limitación: `model.request` no incluye el identificador ni el texto del mensaje del usuario, así que el linaje se limita a la siguiente solicitud `primary` única de la misma sesión, agente y modelo después de una recuperación admitida. Lo único no admitido es el seguimiento del linaje de una solicitud reanudada por goal a través de un recorrido manual acotado; el comportamiento de `/goal resume` se mantiene y no se elimina. La exclusión tras una interrupción es fija de 30 minutos y, si coinciden dos, gana el vencimiento anterior. Las funciones opcionales de la rama no están incluidas.

El acceso es local. `dashboard-launch.html` es el marcador permanente del panel: el mismo archivo se regenera automáticamente en cada arranque del servidor, con el puerto de loopback efímero del momento y una capacidad interna nueva. La capacidad se puede reutilizar en tantas aperturas como haga falta mientras el proceso está en marcha: no caduca a los 60 segundos y no se consume al canjearla. El marcador sigue funcionando tras un reinicio porque ese mismo archivo se actualiza en su sitio; un token de un proceso anterior se rechaza. Una parada ordenada sobrescribe el lanzador con una página inerte de parada que no lleva token. Una vez habilitados, el oyente local y el lanzador siguen disponibles mientras el plugin está en marcha. Un refresco correcto en una pestaña visible mantiene viva esa sesión; 15 minutos sin actividad cierran solo esa sesión, no el oyente. Puede haber como máximo cuatro sesiones autenticadas; el quinto inicio de sesión correcto sustituye a la sesión usada menos recientemente. Cuando una sesión se ha cerrado, la interfaz muestra un texto neutro de reconexión («Open dashboard-launch.html to connect again.» en inglés, equivalente en ruso); vuelve a abrir `dashboard-launch.html` para conectarte, sin `/reload`. Las protecciones de loopback, `Host`, `Origin`, fetch y cuerpo JSON no cambian.

<a id="privacy"></a>

## Privacidad

- Los tokens, las direcciones de correo, los identificadores de cuenta y el texto de las conversaciones no se copian ni se guardan.
- En `usage.json` el perfil se guarda como SHA-256 del identificador con una sal aleatoria; la sal está en el mismo archivo. En el registro, el panel, la notificación y el historial de conmutaciones solo aparecen números de perfil.
- El identificador del mensaje de continuación es un hash calculado a partir de la sesión y los mensajes; el contenido de la conversación no forma parte de él.
- El directorio `~/Library/Logs/OpenCodeRotation/` se crea con permisos `0700` y los archivos con `0600`. `usage.json` y `usage.html` se escriben de forma atómica mediante un archivo temporal; el registro solo se añade, sin reescritura atómica.
- El plugin no envía telemetría ni hace peticiones de red, salvo las llamadas habituales a la API local de OpenCode. La notificación se muestra con `osascript`, sin red, y solo después de que el nuevo perfil se confirma como activo.
- Aparte, sobre la continuación de la respuesta: es una solicitud normal de OpenCode, así que el contexto de conversación ya existente puede enviarse al proveedor bajo la nueva cuenta activa. Es una consecuencia del cambio de perfil, no un envío adicional de datos por parte del plugin.

Las líneas del registro no contienen datos personales, así que puedes adjuntarlas a un informe de problema, pero revísalas antes de publicarlas.

<a id="troubleshooting"></a>

## Diagnóstico

Empieza por el registro: ya contiene el motivo por el que no hubo conmutación.

```bash
tail -n 40 ~/Library/Logs/OpenCodeRotation/rotation.log
grep -c 'quota activated' ~/Library/Logs/OpenCodeRotation/rotation.log
grep 'reason=' ~/Library/Logs/OpenCodeRotation/rotation.log | tail -n 20
```

| `reason=` | Significado |
| --- | --- |
| `cooldown` | No han pasado 60 segundos desde la conmutación anterior, o el error no vino del perfil recién confirmado |
| `stale` | La instantánea del error está desactualizada (más de 120 segundos) o el perfil cambió mientras tanto; repite la solicitud |
| `unavailable` | No se pueden leer la lista de conexiones o el perfil activo, o no hay ningún perfil apto |
| `ambiguous`, `unmatched*`, `retired`, `quarantine` | No se pudo asociar sin ambigüedad un evento de OpenCode con la solicitud; el plugin descartó la conmutación |

Si no hay ninguna línea, comprueba que el directorio está en `~/.config/opencode/plugins/`, que el antiguo `openai-oauth-rotation` se ha sacado de ahí y ejecuta `/reload`.

Cuando la conmutación se confirma pero no hay continuación, el registro lo explica:

| `recovery reason=` | Significado |
| --- | --- |
| `waiting-idle` | La sesión sigue ocupada; el plugin espera a que esté libre y vuelve a comprobar dentro de los 5 segundos |
| `expired` | Se cumplieron los 5 segundos; el intento se abandona |
| `goal-returned`, `prompt-returned` | `/goal resume` o el envío del mensaje volvieron sin error; no demuestran que el modelo haya continuado el trabajo |

`usage.html` se abre en local, sin JavaScript ni recursos externos; sus contadores se actualizan en la siguiente escritura de estado y la página relee el archivo cada 10 segundos. El panel se sirve en `localhost` y se relee cada 2 segundos; `error-history.json` guarda los 100 últimos errores cuando necesitas el motivo de uno concreto.

<a id="faq"></a>

## Preguntas frecuentes

<details>
<summary>¿Se cambia el perfil ante cualquier 429, un bloqueo geográfico o un error de red?</summary>

No. Solo cuentan las cuotas agotadas y los fallos de cuenta confirmados del proveedor `openai`: los tipos de cuota `provider.chatgpt-limit` y `provider.chatgpt-workspace-limit`, o un error `provider.auth` con un `needs_auth` anidado reciente del mismo perfil o con `code`/`error.code` exactamente `subscription_sharing_invalid_user` o `chatpass_v2_invalid_authorization_context`. Un 429 genérico, un timeout, un fallo de red y un 5xx se consideran temporales y no activan la rotación; un bloqueo geográfico tampoco la activa.

</details>

<details>
<summary>¿El plugin elude los límites de ChatGPT?</summary>

No. No aumenta la cuota ni crea cuentas: traslada el trabajo a otro perfil OAuth ya conectado cuando OpenAI informa explícitamente de que el límite está agotado.

</details>

<details>
<summary>¿Cómo se elige la siguiente cuenta?</summary>

Por los números permanentes del panel: el recorrido va en orden ascendente de número, en círculo, empezando estrictamente después del perfil actual y omitiendo los perfiles ya agotados en la cadena actual. Los perfiles sin número conocido van después de los numerados, en el orden de los identificadores; si los números no están disponibles, todo el recorrido usa ese mismo orden de identificadores. El orden de la lista de conexiones no influye en él y no hay aleatoriedad.

</details>

<details>
<summary>¿Por qué no hay continuación de la respuesta tras la conmutación?</summary>

La continuación es de mejor esfuerzo y se envía como máximo una vez. Si la sesión sigue ocupada, en el registro aparece `recovery reason=waiting-idle`: el plugin espera a que esté libre y vuelve a comprobar la sesión dentro de los 5 segundos, tras lo cual escribe `recovery reason=expired` y abandona el intento. Las entradas `recovery reason=goal-returned` y `recovery reason=prompt-returned` solo significan que `/goal resume` o el envío del mensaje volvieron sin error; no demuestran que el modelo haya continuado el trabajo. Una respuesta parcialmente lista y los pasos previos del asistente no impiden la continuación; lo importante es que el último mensaje siga siendo esa respuesta que falló. Una entrada nueva, un cambio de perfil o un historial modificado cancelan el intento.

</details>

<details>
<summary>¿Puede ejecutarse una herramienta dos veces?</summary>

Sí. El plugin no reinicia la solicitud original, sino que pide al modelo que continúe desde el estado actual; no hay garantía fiable de «exactamente una vez», así que revisa el resultado.

</details>

<details>
<summary>¿Por qué el número de perfil del registro puede no coincidir con el del panel?</summary>

El registro y la notificación imprimen la posición del perfil en la lista de conexiones en el momento de la conmutación, mientras que el recorrido y el panel usan los números permanentes: son magnitudes distintas. El historial de conmutaciones se ve mejor en el panel, donde se aprecia qué número corresponde a qué perfil.

</details>

<details>
<summary>¿Dónde se guardan el registro, las estadísticas y el panel?</summary>

En `~/Library/Logs/OpenCodeRotation/`: `rotation.log` (`rotation.log.1` tras la rotación), `usage.json`, `usage.html`. Al desinstalar el plugin, estos archivos permanecen.

</details>

<details>
<summary>¿Hay que configurar algo en `opencode.json`?</summary>

No. Basta con el directorio `plugins/opencode-gpt-rotation` en `~/.config/opencode/plugins/`; si el plugin no se carga, ejecuta `/reload`.

</details>

<a id="contributing"></a>

## Contribuir

Las pruebas usan el test runner integrado de Node y no acceden a la red ni a las cuentas. Desde la raíz del repositorio:

```bash
node --experimental-strip-types --test tests/opencode-gpt-rotation*.test.ts
```

Se necesita Node 22.15 o posterior en la rama 22.x, o 24 o posterior: sin eso `--experimental-strip-types` no funciona.

<a id="support"></a>

## Apoyar al autor

Es opcional. Si el plugin te ha resultado útil, puedes enviar Toncoin (TON) en la red The Open Network a la dirección:

```text
UQC549GT-pEud4eCAzaTPB9mGKye1A5A2gnlNEHSIe3KN1RS
```

<a id="license"></a>

## Licencia

MIT, Copyright (c) 2026 aeemao. El texto completo está en el archivo [MIT](LICENSE).