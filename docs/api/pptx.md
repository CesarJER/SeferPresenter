# Contrato de integración PPTX — P0

Fecha: 2026-11-12. Contrato de paquete: versión 1.

Estado al 2026-11-29. P1–P3 ofrecen preparación, navegación manual y autoría.
P4 incorpora temporizado para paquetes compatibles y la selección de fondo
independiente o vinculado. La aceptación visual y de dispositivos reales
corresponde a P5. PDF queda aplazado.

La base inspeccionada es `d10f541d7f13855d9e6ab4efb4e8f8b7d6a243f4`.
P0 concreta el contrato PDF/PPTX v0.5 y su relevo de 2026-11-12. Se conserva
su historia privada. PPTX tiene prioridad; PDF queda aplazado. Las demos
permanecen detenidas y su evidencia no equivale a aceptación del producto.

## Autoría P3 y guardado

El editor de cada bloque permite elegir extremos inclusivos mediante las paradas
del manifiesto. Las etiquetas muestran página desde 1 y número de grupos nativos
completados desde 0. Los extremos permanecen incluidos; cambiar el rango elimina
sus exclusiones exteriores y las que se convierten en extremos.

La previsualización se abre bajo demanda, es local y muda, y no emite comandos
de sesión. Su barra anterior/siguiente/salto permanece accesible sobre el visor;
el teclado de ese editor no propaga navegación a la proyección. El selector de
página para editar permite restaurar incluso páginas completamente excluidas.
Excluir una parada quita solo ese destino: el siguiente seek conserva su
`completedGroups` original y reconstruye el estado visual acumulado.

«Dividir antes de esta parada» conserva el ID del bloque izquierdo y crea un ID
nuevo para el derecho. Ambos referencian el mismo paquete, sin reconversión. La
concatenación de sus destinos coincide con la del bloque original. Si hay paradas
excluidas justo antes del corte, el izquierdo termina en la última parada incluida:
queda un hueco nativo explícito y no se reintroducen destinos excluidos.

Los bloques vecinos compatibles conservan instancia y nodo iframe cuando sus
extremos son consecutivos en `manifest.stops`, también al volver atrás. Un hueco,
solapamiento o bloque de otro tipo intermedio inicia otra instancia; los saltos
dentro de un bloque conservan instancia y buscan la coordenada nativa solicitada.
El manifiesto se carga por paquete, sin recargarlo por cada cambio de rango.

El editor carga los manifiestos de los bloques del borrador para verificar el
paquete y habilitar la edición del rango antes de guardar. Al guardar se usa el
recorrido actual del catálogo, con ETag e `If-Match`. El editor conserva el
borrador ante un conflicto 412.
No se crea otra API de guardado. Los paquetes preparados permanecen inmutables.
Control muestra el nombre base del archivo desde el catálogo administrativo.
El preparador lo registra como `sourceName` en el índice privado de preparación.
Los paquetes anteriores sin nombre usan una etiqueta genérica. El identificador
del paquete sigue siendo la referencia persistida en el catálogo.
Elegir «Usar tiempos grabados de este paquete» acepta el mapa del paquete
referenciado por ese bloque. Las correcciones de tiempos siguen requiriendo
aceptación en el perfil de preparación antes de que aparezca esa opción.

## Paquete inmutable

`PptxPackageManifest` es el contrato entre preparador, registro servidor y host.
Solo contiene datos de proyección; originales, notas, nombres/rutas locales,
informe detallado y staging permanecen privados. No publicar directamente la
salida completa de `convert()`: también puede contener notas y metadatos.

| Campo | Regla de versión 1 |
| --- | --- |
| `schemaVersion` | Literal `1`. Rechazar versiones desconocidas. |
| `packageId` | SHA-256 del manifiesto canónico sin su propio campo `packageId`. |
| `sourceSha256` | SHA-256 de los bytes originales; no depende del nombre/ruta. |
| `preparation` | Revisión exacta del motor, versión del preparador/host y hash del perfil efectivo completo. Cambiar cualquier salida, mapa o recurso crea otro paquete. |
| `viewport` | Dimensiones positivas y finitas en píxeles CSS; conservar proporción. |
| `entryPath`, `files` | Entrada de proyección y archivos propios del paquete; cada uno lleva ruta relativa, hash y tamaño en bytes. La entrada debe existir en `files`. |
| `resources` | Bytes finales compartibles por hash, URL final de mismo origen, MIME, tamaño, hash de origen y transformación aplicada. `transform: 'identity'` conserva bytes. |
| `pages` | Índices nativos contiguos desde cero y cantidad de grupos `timing.main` por página. Conservar el índice fuente aunque una página no figure en el recorrido. |
| `stops` | Recorrido ordenado y sin duplicados de poses estables seleccionables. No es una lista de objetos ni de todos los efectos automáticos. |
| `timing` | Mapa completo validado o `null`. No inventar tiempos para cubrir una grabación parcial. |
| `audio` | Ocurrencias nativas separadas de la identidad del recurso. |
| `capabilities` | Capacidades comprobadas para ese paquete. Pausa `after-motion`; recuperación `stable-exact-intermediate-limited`. |
| `diagnostics` | Códigos controlados, severidad y página opcional (`null` si es global). El detalle privado no viaja en este campo. |

Serialización canónica: JSON UTF-8 sin BOM ni espacios de formato, claves de
objetos ordenadas lexicográficamente, orden de arrays conservado, números JSON
finitos; omitir únicamente `packageId` en el hash del manifiesto. Ordenar las
listas sin semántica de recorrido antes de calcularlo: `files` por `path`,
`resources` por `sha256`, `audio` por `occurrenceId`. Rechazar claves desconocidas
en los DTOs PPTX nuevos; no endurecer incidentalmente catálogos antiguos.

Los hashes son 64 dígitos hexadecimales en minúsculas; tamaños, índices, recuentos
y versiones son enteros seguros no negativos. Los tiempos son finitos y no
negativos; un intervalo termina después o en su inicio. IDs, rutas y códigos
son textos acotados, sin coerción desde otros tipos. Comprobar unicidad y todas
las referencias, hashes y tamaños contra los bytes finales. Un paquete aceptado
tiene al menos una página, una parada y una capacidad de reproducción válida;
los diagnósticos de error impiden su publicación. Los archivos propios usan
referencias relativas y no incrustan su futuro `packageId`, evitando un ciclo
entre sus bytes y el hash del manifiesto.

La clave de caché de preparación usa `schemaVersion`, `sourceSha256` y todos los
campos de `preparation`, con la misma serialización. La versión del preparador
incluye cambios de extracción, filtrado, host y generación de mapas. Un cambio
del perfil o mapa aceptado debe invalidar esa clave. `packageId` identifica el
resultado; una caché no autoriza sustituir una referencia existente.

Rutas previstas bajo la raíz de datos ya resuelta por el producto:

```text
private/pptx/                         originales, solo lectura al preparar
private/pptx-processing/              staging, caché e informes privados
public/pptx/packages/<packageId>/     manifest.json y files
public/pptx/packages/index.json      índice de publicación del preparador
public/pptx/assets/<sha256>.<ext>     recursos finales compartidos
```

Las URLs de `resources` se generan desde el registro, nunca desde una relación
externa del documento. Los archivos del paquete usan rutas relativas con `/`,
sin segmentos vacíos, `.`/`..`, prefijo absoluto, barras inversas, escapes URL ni
symlinks. Los recursos aceptan exclusivamente URLs administradas de mismo origen;
rechazar esquemas, autoridad, query, fragmentos y traversal, también codificado.
Comprobar el destino resuelto dentro de la raíz autorizada antes de escribir.

P1 publica un paquete completo mediante staging privado y sustitución atómica
de su índice. Nunca reemplaza bytes de un paquete aceptado. Un fallo conserva
el paquete e índice previos; los residuos de staging se limpian solo dentro de
la raíz del trabajo. Preparar no añade bloques al catálogo. La eliminación de
paquetes/recursos referenciados es otra operación explícita.

El worker realiza lectura, conversión y render; devuelve los bytes preparados
sin crear staging, adquirir bloqueos ni publicar. El proceso padre mantiene el
bloqueo exclusivo, staging, rollback y el compromiso final del índice público.
El timeout termina solo la conversión; no puede interrumpir la publicación.
Los fallos de escritura se propagan tras intentar restaurar la versión anterior.
Si falla la limpieza de staging o la liberación del bloqueo, la operación añade
un aviso explícito a sus diagnósticos, sin modificar el manifiesto inmutable ni
convertir una publicación ya comprometida en un supuesto error sin efectos.

El preparador actual es `1.0.4`. Corrige la duración por defecto de transición,
desactiva reloj y comandos multimedia nativos antes de iniciar el visor,
calcula el hash CSP `script-src` sobre el cuerpo literal del `<script>` final y
acepta etiquetas `TIMING` reales de PowerPoint (`clickCount` intervalos + `advTm`).
Caché y registro rechazan paquetes de
otras versiones, incluso con hashes correctos: deben prepararse de nuevo desde
el original para aplicar el saneamiento vigente. Esto crea otro paquete;
no modifica ni elimina el anterior y no cambia sus referencias en el catálogo.

## Paradas, bloque y selección

`PptxStop = { pageIndex, completedGroups }`: ambos son enteros no negativos.
`completedGroups` cuenta grupos nativos completados, entre cero y
`pages[pageIndex].nativeGroupCount`. Es la coordenada de pose estable que usa
`seek(pageIndex, completedGroups)`; no incluye milisegundos dentro del movimiento.
La identidad es el par dentro de un `packageId`, sin identificador decimal.

La entrada tras transición y grupos automáticos iniciales es la primera pose
estable seleccionable de la página. Los grupos automáticos permanecen en los
datos nativos y en el mapa de movimientos; no crean clics adicionales. P1 debe
identificar las fronteras estables tras cada cadena automática. Una página sin
grupos tiene la parada `{ pageIndex, completedGroups: 0 }`. No publicar un paquete
manual si no se puede construir su recorrido estable de forma determinista.

`PptxBlockData` es `Slide.pptx` para `type: 'pptx'`. Los campos
comunes `id`, `label`, `lines` y `background` siguen el contrato de Slide;
`lines: []` evita contenido textual ficticio. No usar `mediaSrc` para un HTML.

| Campo del bloque | Validación |
| --- | --- |
| `packageId` | Paquete exacto del registro, íntegro y de versión soportada. |
| `range.first`, `range.last` | Paradas presentes; extremos inclusivos en el orden de `manifest.stops`, primero ≤ último. |
| `excludedStops` | Paradas nativas únicas del interior del rango, editables en P3. No excluir extremos ni alterar el modelo nativo. Cliente y servidor rechazan duplicados, destinos inexistentes y exclusiones fuera del rango. |
| `playback` | `manual` exige capacidad manual. `timed` exige mapa completo y aceptación explícita del operador para esta versión del paquete. P4 reserva vídeo incrustado para el modo manual. |
| `background` | `none`, `independent` o `linked` con una ocurrencia de fondo válida. `linked` requiere temporizado. |

En manual y en la previsualización se seleccionan poses estables con audio
PPTX silenciado. En temporizado, Control inicia el transporte desde el bloque
seleccionado y conserva sus controles de selección directa.

Los generadores de pasos cliente y servidor recibirán el mismo manifiesto validado
desde su registro de paquetes; se expanden rango y exclusiones en el orden de
`stops` a `PptxPresentationStep`. El catálogo conserva referencias, no una segunda
copia del recorrido. Control espera a que el manifiesto esté disponible antes de
habilitar navegación; no inventa un paso normal durante la carga. Audience recibe
el bloque activo y su destino aceptado, sin necesitar el recorrido global.

P2 amplía el comando existente `SELECT_STEP` con `pptxTarget: PptxSelectionGuard`.
El guard es obligatorio cuando el destino es PPTX: presentación, `slideId`,
paquete y parada deben coincidir con el paso que el servidor resuelve desde
`stepIndex`. Un índice antiguo que ahora apunta a otro contenido se rechaza.
Los comandos antiguos conservan su comportamiento para destinos no PPTX.
Una selección directa de bloque entra por su primera parada (última al navegar
hacia atrás); no usa `targetVerse` ni `subslideIndex` como coordenadas PPTX.

Paquete ausente, corrupto o no soportado produce un error visible y conserva la
selección aceptada. Import/export conserva la referencia exacta; el servidor
comprueba disponibilidad antes de guardar/activar contenido. No hay sustitución
automática por otra versión. El guardado mantiene ETag/If-Match y el borrador
actual ante conflicto. No se transfieren originales con el JSON del catálogo.

## Mapa temporal y dos roles de audio

Todo tiempo del paquete usa milisegundos desde el inicio del PPTX fuente.
`PptxTimingMap.stops` asigna una posición estable a cada parada; `motions` registra
las transiciones y grupos, su inicio original/efectivo y duración. La activación
de un movimiento y la pose estable de su `target` son coordenadas distintas.
En una transición `nativeGroupIndex` es `null`; en un grupo es su índice nativo.
Los destinos internos de grupos automáticos pueden no ser paradas seleccionables.

El mapa incluye todos los movimientos del recorrido, duraciones finitas, orden
coherente y fronteras de pausa que no corten cadenas automáticas. No se linealizan
triggers interactivos ni repeticiones infinitas. Los ajustes conservan el inicio
original y el efectivo, no alargan silenciosamente el plazo final y requieren
aceptación del operador. Un mapa parcial/conflictivo no habilita temporizado;
el paquete puede seguir siendo manual si esa capacidad es válida por sí misma.

`PptxAudioOccurrence` identifica un uso nativo por `occurrenceId`, página y cue.
Referenciar el mismo `resourceSha256` no comparte su ciclo de reproducción.
Comandos nativos de disparo, loop y fin permanecen en los datos del motor; los
campos de tiempo permiten recuperar un objeto activo, sin ejecutar eventos
históricos. Cada ocurrencia tiene volumen finito entre 0 y 1. `timing: null`
indica que no hay un intervalo lineal aceptado para recuperación temporizada.
Si una ocurrencia necesaria no tiene intervalo recuperable, no habilitar la
capacidad temporizada que requiere ese audio sin resolverla o excluirla
explícitamente en el perfil aceptado.

Como máximo una ocurrencia del paquete tiene rol `background`. Si el archivo
contiene varios candidatos, resolverlos en el perfil aceptado o deshabilitar la
capacidad afectada; no elegir uno silenciosamente. P4 conserva como máximo un
fondo activo en la sesión:

- `none`: no inicia fondo; los objetos conservan su papel propio.
- `independent`: el audio general mantiene su transporte; un salto PPTX no lo busca.
- `linked`: el host reproduce la ocurrencia de fondo vinculada al transporte PPTX.
  Los otros usos del mismo recurso se reproducen como ocurrencias de objeto.

El adaptador mantiene silenciados los comandos multimedia del motor y reproduce
las ocurrencias lineales aceptadas de ambos roles con el mismo reloj. Cada
ocurrencia posee su propio elemento de audio. Al entrar en fondo vinculado,
el servidor detiene el audio general y reserva el fondo hasta salir del ámbito.
La escucha PPTX de Presenter y Audience se puede silenciar localmente.

La posición vinculada en ms es `resourceOffsetMs + pptxPositionMs - startMs`.
Antes de `startMs` y después de `endMs` hay silencio; un rango intermedio conserva
la coordenada fuente. No recrear el fondo al cambiar página o bloque contiguo.
Un salto corta objetos anteriores y no reproduce sonidos omitidos. El snapshot
solo recupera objetos que deberían seguir activos, con offset y sin duplicados.
Salir del ámbito detiene su fondo vinculado sin restaurar una pista anterior.

## Estado de sesión y transporte

P2 añade `pptxState: PptxProjectionState | null` al estado de proyección y su
recorte Audience. `instanceId` lo genera el servidor al entrar en un ámbito PPTX;
se conserva entre rangos consecutivos compatibles del mismo paquete y políticas.
Una salida, hueco, cambio de paquete/políticas o sesión crea otro ámbito.
`operationId` lo genera el servidor en cada selección/salto o cambio de transporte;
correlaciona imagen, transporte y audio derivados. Ninguno concede autorización.

En manual `transport` es `null`. P4 añade un transporte PPTX con posición base,
ancla servidor, versión, estado, límite y pose final, reutilizando el cálculo de timeline y reloj
existentes. Velocidad fija 1 y sin bucle implícito. No usar elementos audio como
reloj maestro, no emitir frames/ticks en snapshots ni crear otro canal o sesión.
El fondo independiente conserva el transporte general de audio; el vinculado y
los objetos derivan de la única ancla PPTX, sin otra copia que los gobierne.

P4 incorpora `PPTX_TRANSPORT` a RemoteCommandPayload con PLAY/PAUSE/STOP,
instancia y versión esperada, bajo la misma autorización y reducer. Los saltos
siguen entrando por SELECT_STEP. Una acción de instancia o versión vieja falla
sin mutar estado. Stop vuelve al inicio del rango y queda detenido. Un salto
conserva play/pause. Play desde el inicio fuente incluye su preámbulo. El
recorrido automático cruza bloques contiguos compatibles con la misma ancla,
y mantiene la última imagen al alcanzar el límite. Al final fuente, conserva
la espera final del mapa. Al principio y final del audio puede haber silencio.
El servidor publica cambios de parada o transporte, nunca frames. Los
snapshots completos de cliente no pueden instalar ni sustituir un transporte
PPTX. Mientras el bloque es temporizado, el reloj general no selecciona pasos.

Pausa estable: inmediata. Durante movimiento: el servidor calcula la siguiente
frontera estable común y publica `pendingPause` con posición y tiempo servidor.
La base sigue en reproducción hasta esa frontera; después se fija esa posición
y estado pausado. El cliente limita la posición a la frontera aunque el cambio
de estado final llegue tarde. Repetir PAUSE no la desplaza. PLAY cancela la pausa
pendiente; STOP/salto invalidan la operación anterior. No usar `idle` local ni
adoptar los 120 ms de asentamiento de laboratorio como valor de producto.

El gate existente de `stateEpoch/stateRevision` ordena snapshots. La sesión,
instancia, operación y paquete vigentes invalidan cargas y callbacks antiguos.
Una reconexión toma el snapshot, no una cola histórica de clics. En pose estable
se reconstruye el estado acumulado. Durante movimiento puede congelar una pose
y converger al final común: **no continúa exactamente el tramo intermedio**.
La UI muestra esa limitación; carga, autoplay y error locales no cambian
la selección canónica. La correlación del transporte va dentro del mismo snapshot,
evitando una carrera entre una selección nueva y una timeline anterior.

## Módulo opcional, seguridad y aceptación por entrega

P1 es autocontenido en `modules/pptx/`, con package/lockfile propios y
PPTX2HTML consumido desde el archivo upstream de la revisión exacta
`c8a96ebef4516e9d483c0bc54c61a3245c15aeb4`. El lockfile registra URL y checksum
reales al instalar; no basta fijar `1.0.0` ni una rama. Distribuir su licencia
MIT y actualizar avisos al incorporar sus bytes. Sin dependencia en el núcleo,
sin instalación automática al arrancar, sin fork ni evaluador paralelo.
La imagen Docker incorpora el módulo al construirse con su lockfile propio.
Consulte [preparar presentaciones PPTX en Docker](../operations/deployment.md#preparar-presentaciones-pptx-en-docker).

El host de P2 carga bajo demanda el runtime de la misma revisión. Debe aislar
HTML/estilos y desactivar navegación/teclado/gestos/autoplay propios. Preview
separada y muda. Un iframe solo usa un puente de mensajes validado por ventana,
instancia, operación y paquete; no adquiere autoridad. Antes de habilitarlo,
verificar CSP/sandbox, escape de texto, URLs, fuentes y eliminación de notas,
scripts/handlers del documento y enlaces activos. Solo se ejecuta runtime de
confianza distribuido por el módulo. Un hash acredita identidad, no seguridad
del HTML. No copiar el servidor ni accesos internos del laboratorio.

Context7 cubre la API pública actual, sin garantizar esta revisión. P0 contrastó
la copia fijada de README, package.json, LICENSE y `src/runtime/player.js`:
`seek` recibe grupos completados y el tiempo opcional congela una pose; no ofrece
un contrato de reanudación intermedia exacta. P4 adapta `render`,
`previewTransition` y `renderTransition` de esa revisión y sustituye su
planificación autónoma. La evaluación de poses y transiciones sigue siendo
del motor. Verificar esta interfaz al cambiar la revisión.

| Entrega | Checks de aceptación, con fixtures sintéticos/raíces temporales |
| --- | --- |
| P0 | Tipos sin DOM/SDK mediante arquitectura, typecheck app/Node, enlaces y revisión de correspondencia con los recorridos actuales. No valida runtime PPTX. |
| P1 | Validadores del manifiesto; hashes/caché/versiones; deduplicación; misma entrada/perfil; conversión fallida sin reemplazo; módulo ausente; originales intactos. Límites explícitos de bytes de entrada/salida, ZIP expandido/partes/ratio, páginas/grupos/recursos, memoria y timeout antes de ejecutar el motor. Rechazar traversal, symlinks, ZIP cifrado/corrupto, macros/OLE ejecutables y descargas externas. Conservar fallbacks gráficos del motor. |
| P2 | Validación cliente/servidor equivalente, round-trip, destinos/rangos inválidos, guard de contexto, paquetes ausentes, errores y cargas obsoletas. Control → Audience con Presenter cerrado y transporte real; entrada/reconexión estable; regresión normal/quiz/Scripture. |
| P3/P4 | Rangos/exclusiones y continuidad de instancia; mapa aceptado; fondo/objetos, pausa común, saltos pausados y no replay. Aceptación distribuida de recuperación limitada, i18n/RTL y accesibilidad. |
| P5 | Navegadores/dispositivos y audio físico que se anuncien como soportados; no extrapolar headless a segundo plano o hardware. |

P1 fijará presupuestos operativos como parámetros explícitos del preparador y
probará su rechazo; no se anuncian valores calibrados aquí. P2 validará de nuevo
referencias, límites y capacidades antes de guardar/seleccionar. No normalizar
entradas malformadas para convertirlas en válidas. Errores y ausencia del módulo
son resultados distintos; ninguno impide usar las funciones existentes.

## Recorrido de conexión pendiente

| Propietario actual | Cambio de la entrega correspondiente |
| --- | --- |
| [presentation.ts](../../src/types/presentation.ts), [validation.ts](../../src/utils/validation.ts), [normalizePresentation.ts](../../src/utils/normalizePresentation.ts), [content-validation.mjs](../../server/content-validation.mjs) | P2: tipo real, datos de bloque, validación antes de normalizar y round-trip. |
| [navigationUtils.ts](../../src/utils/navigationUtils.ts), [projection-state-reducer.mjs](../../server/projection-state-reducer.mjs) | P2: mismo manifiesto, pasos PPTX, guard del destino y selección canónica. |
| [sync.ts](../../src/types/sync.ts), [local-server.mjs](../../server/local-server.mjs), [useSyncState.ts](../../src/hooks/useSyncState.ts) | P2/P4: validación de emisores/handlers, snapshot, recorte Audience y recuperación, conservando permisos/epoch/revision. |
| [PresenterScreen](../../src/components/presenter/PresenterScreen.tsx), [AudienceScreen](../../src/components/audience/AudienceScreen.tsx), [SlideVisualizer](../../src/components/shared/SlideVisualizer.tsx) | P2: host pasivo desde props, compartido por Presenter/Audience, lazy y con error visible. |
| [PresentationEditor](../../src/components/control/PresentationEditor.tsx), [SlideRow](../../src/components/control/SlideRow.tsx), [ImportExportPanel](../../src/components/control/ImportExportPanel.tsx) | P2/P3: elegir paquete ya preparado, bloque manual, conservación del import JSON y borrador; autoría de rangos después. |
| [audio.ts](../../src/types/audio.ts), [timelineManager.mjs](../../server/timelineManager.mjs), [audio-timeline-sync.mjs](../../server/audio-timeline-sync.mjs), [useAudioTimelineApplicator](../../src/hooks/useAudioTimelineApplicator.ts) | P4: reutilizar cálculo/infraestructura de timeline; un salto PPTX requiere destino exacto, sin heredar el umbral de 1 s del enlace audio/slide actual ni crear seek circular desde cues. |

Referencias: [sincronización](../architecture/synchronization.md),
[API realtime](realtime.md), [API HTTP](http.md),
[desarrollo](../development/guide.md),
[PPTX2HTML fijado](https://github.com/g21589/PPTX2HTML/tree/c8a96ebef4516e9d483c0bc54c61a3245c15aeb4).
