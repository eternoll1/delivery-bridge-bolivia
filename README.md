# Delivery Bridge Bolivia

Panel web local para cotizar, preparar y seguir **envíos de paquetes en moto** (y en auto, como
flujo aparte) en **Yango**, **Uber Envíos** e **inDrive Entregas**. Usa las cuentas personales de
cada app en un celular Android conectado por USB.

Versión vigente: **0.7.0**. Carpeta oficial única: `D:\YangoBridge\web` (las versiones quedan en
GitHub; no se crean copias por versión).

## Qué hace

- **Importa pedidos** en JSON (formatos SAP, QPOS y Motoclick), uno o por lotes. Los normaliza,
  valida coordenadas, detecta duplicados y decide si cada pedido es **elegible** o **solo
  consulta** (completado, cancelado, asignado o de prueba).
- **Cotiza y compara** los tres proveedores:
  - Lee el precio real de cada app en el celular y marca la mejor opción.
  - **El operador elige** el proveedor y la elección queda guardada.
- **Prepara y solicita el envío** con el botón **Enviar**:
  - Yango: moto, destinatario "Yo" y los mensajes de recogida y entrega por separado;
  - inDrive: teléfono del cliente y comentario para el repartidor;
  - Uber: Moto, nombre y teléfono del cliente e instrucciones de entrega y de recogida;
  - al final, una **última confirmación** con el precio real; solo si el operador acepta se
    pulsa Pedir (Yango), Ofrece tu precio (inDrive) o Confirmar entrega (Uber), una sola vez.
- **Sigue el envío**:
  - estados Solicitado, En camino, Entregado, Cancelado y En revisión;
  - avisos en cada cambio de estado e historial con fecha y hora;
  - alerta si pasan 5 minutos sin repartidor.
- **Registra todo** en SQLite:
  - bitácora de cambios y cierres por fecha (hora de Bolivia);
  - exportación CSV/JSON;
  - respaldo diario automático.
- **Opcional:**
  - API oficial de Yango Delivery, para cotizar sin celular y crear hasta 4 envíos a la vez;
  - **Delivery Agent**, una APK auxiliar de solo lectura que acelera las lecturas de pantalla.

El sistema **nunca solicita un repartidor por su cuenta**. Al pulsar **Enviar**, Yango, inDrive y
Uber quedan preparados y el panel pide una **última confirmación con el precio real**; solo
entonces se pulsa una vez Pedir (Yango), Ofrece tu precio (inDrive) o Confirmar entrega (Uber), y
solo si la pantalla coincide con lo confirmado. La confirmación por API sigue siendo manual.

## Últimos cambios

### Versión 0.7.0

- **Proyecto ordenado:** código en `src/` por área (core, android, yango, providers), verificaciones
  en `verificacion/` (se ejecutan todas con `node verificar.cjs`), herramientas en `herramientas/`
  y documentación de la API de Yango en `docs/`. Se eliminaron las copias por versión y el
  emulador Android (no se usaban).
- **Uber cotiza de nuevo y más rápido:** Uber cambió la pantalla "Opciones de entrega" y ahora
  se lee con `uiautomator` / Delivery Agent (el OCR confundía etiquetas del mapa con la ruta).
  Medido en el A72 con el agente el 25/12/2026: **19 s** desde el inicio de Uber y **4 s** si la
  ruta ya está puesta (antes 71–110 s o fallaba). Se recupera si la lista de opciones queda
  expandida o si Uber quedó en "Revisa la entrega".
- **Envío directo en Uber (moto):** Enviar elige Moto, pulsa Siguiente (y "Confirma el punto de
  partida" si aparece), escribe nombre y teléfono del cliente y las instrucciones de entrega y de
  recogida, verifica todo y pide la última confirmación con el precio de "Confirmar entrega".
  Validado en el A72 hasta "Confirmar entrega" (sin pulsarlo): preparar tarda 12–32 s.
- **Corregido:** desde el 18/12 faltaban cuatro funciones del servidor y la solicitud real de
  Yango e inDrive fallaba; restauradas, con una verificación nueva que lo detecta.

### Versión 0.6.0

- **Pedido por coordenadas o Google Maps:** en "Importar pedidos" → *Pedido por coordenadas o
  enlace de Google Maps* se escribe el comercio y el cliente como `lat, lon`, enlace largo de
  Google Maps o enlace corto (`maps.app.goo.gl`, que el servidor abre en Google para leer las
  coordenadas). En el JSON también se aceptan `from_location` / `to_location` con esos formatos.
- **Dos celulares (A72, A26…):** selector *Celular en uso* en "Celular remoto"; se recuerda en
  `database\dispositivo.txt`. Errores de ADB claros (más de un celular, sin autorizar, sin cable…).
- **Escritura de los dos campos de Yango más robusta:** se escribe por partes, se verifica que
  quede idéntico al mensaje del pedido y, si no, se borra y se reescribe una vez. Si sigue mal,
  se detiene sin pedir nada.
- **Anuncios de Yango:** si una promoción tapa la pantalla se cierra con su botón ("Cerrar",
  "Ahora no", "Omitir"…), solo si no hay ninguna palabra de confirmación o pago en pantalla.
- **Visor del celular sin congelarse:** cada captura tiene 10 s como máximo; se conserva la
  última imagen con su antigüedad y se reintenta solo.
- **Etapas de la solicitud:** Preparado → Solicitud enviada (sin confirmar) → Confirmada.
  Un resultado desconocido nunca se repite solo.
- **Enlace de seguimiento:** se guarda si aparece en la pantalla de la app o si el operador lo
  pega; se muestra con *Copiar enlace*. Nunca se inventa.
- **Registro de operaciones y precios:** por pedido y etapa (precio del JSON, cotizado, final,
  diferencia, distancia, celular, duración, reintentos, error, seguimiento). Se ve en el
  comparador, va en el JSON de cierres y se descarga en CSV.
- **Delivery Agent:** si la APK no está compilada o no se instala, se avisa una vez y se sigue con
  ADB normal (sin reintentos).
- Panel más limpio: herramientas de diagnóstico en *Herramientas avanzadas*.

## Tecnologías

| Componente | Tecnología |
|---|---|
| Servidor | Node.js ≥ 22.13 (módulos nativos, `node:sqlite`), **sin dependencias npm** |
| Interfaz | HTML, CSS y JavaScript sin frameworks (`public/`) |
| Base de datos | SQLite (archivo local) |
| Control del celular | ADB (Android Platform Tools) y `uiautomator` |
| Lectura de mapas (Uber, respaldo) | OCR incluido en Windows 10/11 (`src/android/ocr.ps1`) |
| Detector de uso manual | `adb shell getevent` (pantalla y botones físicos) |
| Delivery Agent (opcional) | Kotlin, instrumentación Android (`UiAutomation`), sin root ni accesibilidad |

## Estructura

```
D:\YangoBridge\
├─ web\            ← este repositorio
├─ android-sdk\    platform-tools (adb.exe)
├─ config\         yango-api.json (opcional; nunca se sube)
├─ database\       yango-bridge.sqlite (se crea solo)
├─ backups\        respaldos SQLite diarios
├─ logs\           errores del servidor y registro de la automatización
└─ diagnosticos\   pantallas guardadas tras solicitar (para validar cambios de las apps)
```

Los datos, secretos y registros viven **fuera** de `web\`. El servidor los busca en la carpeta
superior. `.gitignore` impide subirlos por error.

```
web\
├─ server.cjs          servidor HTTP y API (su cabecera documenta todas las rutas)
├─ verificar.cjs       ejecuta todas las verificaciones automáticas
├─ public\             panel web (HTML, CSS y JavaScript sin frameworks)
├─ src\
│  ├─ core\            pedidos, comparador, historial, cierres y registro de operaciones
│  ├─ android\         ADB, Delivery Agent, detector de uso manual, OCR y lectura de pantallas
│  ├─ yango\           cotización, formulario y solicitud en la app de Yango; API de Yango
│  └─ providers\       un adaptador por proveedor: Yango, Uber, inDrive, API de Yango, estimación
├─ verificacion\       verificaciones automáticas; pantallas\ = pantallas reales anonimizadas
├─ herramientas\       diagnostico.cjs (tiempos en el celular real)
├─ docs\yango-api\     plantilla de configuración y colección Postman de la API de Yango
└─ agent-android\      código Kotlin del Delivery Agent (APK opcional)
```

| Archivo | Función |
|---|---|
| `src/core/importer.cjs` | Lectura, normalización, coordenadas, enlaces de Google Maps y elegibilidad. |
| `src/core/quotes.cjs` | Comparador de proveedores. |
| `src/core/order-log.cjs`, `src/core/reports.cjs` | Historial, vigilante de 5 minutos, bitácora, cierres, CSV y respaldos. |
| `src/core/operations.cjs` | Registro de operaciones y precios por etapa, y enlaces de seguimiento. |
| `src/android/adb.cjs`, `agent.cjs`, `touch-guard.cjs` | ADB con tiempo límite, Delivery Agent y detector de uso manual. |
| `src/android/android-ui.cjs`, `ocr.cjs` | Lectura de pantallas comunes y OCR de Windows. |
| `src/android/automation-log.cjs` | Registro de la automatización (sin datos personales). |
| `src/yango/yango-ui.cjs`, `yango-details.cjs` | Cotización, formulario de Yango y pulsación de Pedir tras la confirmación. |
| `src/yango/yango-envios.cjs` | Envíos por la API oficial de Yango (opcional). |

## Requisitos e instalación en Windows

1. **Node.js 22.13 o superior** ([nodejs.org](https://nodejs.org)). Compruébalo con `node -v`.
2. **Android Platform Tools.** Descomprime la carpeta `platform-tools` en
   `D:\YangoBridge\android-sdk\platform-tools\`. Si `adb.exe` está en otra ruta, defínela en la
   variable `YANGO_ADB`.
3. **Código.** Clona o copia el repositorio en `D:\YangoBridge\web`.
4. **No hace falta `npm install`**: el proyecto no tiene dependencias.
5. **Delivery Agent (opcional):** la APK no viene en el repositorio; compílala una vez (ver
   *Delivery Agent* más abajo). Sin ella el sistema funciona con ADB normal, algo más lento.
6. **Prueba la instalación** desde `D:\YangoBridge\web`:

   ```powershell
   node verificar.cjs
   ```

   Cada verificación imprime **OK**; al final, `14/14 correctas`. No usan el celular ni la base real.

### Actualizar a una versión nueva

1. Detén el servidor (`Ctrl+C`).
2. En `D:\YangoBridge\web`: `git pull` (o reemplaza la carpeta por la nueva copia).
3. Si cambió `agent-android\`, vuelve a compilar la APK y desinstala la anterior del celular:
   `adb uninstall bo.deliverybridge.agent` (el servidor instala la nueva al cotizar).
4. Ejecuta `node verificar.cjs` y vuelve a iniciar con `node server.cjs`.

La base de datos, los respaldos y los registros (`D:\YangoBridge\database`, `backups`, `logs`)
no se tocan al actualizar; las tablas nuevas se crean solas.

### API de Yango Delivery (opcional)

1. Copia `docs\yango-api\yango-api.ejemplo.json` a `D:\YangoBridge\config\yango-api.json`.
2. Escribe el token en ese archivo.
3. Con solo el token, Yango aparece en el comparador como "Yango (API)" y se cotiza sin celular.
4. Con `"envios": true` se habilita crear envíos desde el panel, siempre con confirmación del
   operador.

Esta API requiere cuenta de empresa en Yango: **es opcional y no hace falta para el flujo
normal**. El token nunca se guarda en la base, en los registros ni en el navegador.

## Cómo iniciar el sistema

```powershell
cd D:\YangoBridge\web
node server.cjs
```

1. Abre **http://127.0.0.1:3000** en el navegador del mismo equipo. El servidor no acepta
   conexiones de otros equipos y exige un token de sesión que cambia en cada arranque.
2. Para detenerlo, pulsa `Ctrl+C`.

Variables de entorno opcionales (defínelas antes de arrancar, por ejemplo
`$env:YANGO_AGENTE = 'no'`):

| Variable | Por defecto | Uso |
|---|---|---|
| `YANGO_DEVICE` | el elegido en el panel o el único conectado | Serial del celular (`adb devices`). Con dos celulares, elígelo en *Celular en uso* (o define esta variable). |
| `YANGO_ADB` | `..\android-sdk\platform-tools\adb.exe` | Ruta de `adb.exe`. |
| `YANGO_AGENTE` | encendido | `no`: las lecturas al cotizar vuelven a ADB (sin Delivery Agent). |
| `YANGO_DETECTOR` | encendido | `off`: desactiva el detector de uso manual. |
| `YANGO_MODO` | rápido | `seguro`: lecturas más lentas y conservadoras. |
| `YANGO_TARIFF_CLASS` | `courier` | Abre Yango directo en Envíos; `off` para no forzarlo. |
| `YANGO_MINUTOS_REVISION` | `5` | Minutos sin repartidor antes de pasar a "En revisión". |
| `YANGO_CIUDAD` | `Santa Cruz de la Sierra` | Ciudad de trabajo: inDrive descarta resultados de otras localidades (Cotoca, Montero…). |

**Diagnóstico.**

- `node herramientas/diagnostico.cjs apps | yango | lote` mide tiempos en el celular real.
- Los errores inesperados quedan en `D:\YangoBridge\logs\bridge-AAAA-MM-DD.log`.
- **Registro de la automatización:** `D:\YangoBridge\logs\automatizacion-AAAA-MM-DD.log` anota cada
  comando enviado al celular, su duración y su resultado, y el inicio y fin de cada proveedor.
  Sirve para ver dónde se quedó una cotización. El texto escrito (direcciones, mensajes) no se
  guarda.
- **Cortes breves del USB:** si el celular se desconecta un momento, ADB espera hasta 20 s a que
  vuelva y repite el comando una vez. Si un proveedor falla, el comparador sigue con el siguiente.

## Cómo configurar Android

1. **Depuración USB.**
   - Activa *Opciones de desarrollador* (toca 7 veces *Número de compilación*).
   - Enciende **Depuración USB**.
   - Conecta el cable y acepta la huella del equipo en el celular.
   - `adb devices` debe mostrar el celular como `device`.
2. **Apps.** Instala **Yango**, **Uber** e **inDrive** con sus **cuentas personales** y sus
   métodos de pago ya configurados. El sistema no los cambia.
3. **Pantalla.** El celular debe estar desbloqueado y con la pantalla encendida mientras se
   cotiza. Conviene subir el tiempo de apagado de pantalla.
4. **Comprobar.** En el panel, la pestaña **Celular remoto** tiene *Comprobar USB* y *Mostrar
   pantalla* para ver lo que ve el sistema.
5. **No usar el celular mientras se cotiza.** El detector de uso manual reconoce un toque humano:
   - antes de empezar: el proveedor queda como "Celular en uso: no se cotizó";
   - durante la cotización: la automatización se detiene y el resultado se descarta.

### Delivery Agent (opcional, más rápido)

La APK auxiliar lee la pantalla en 0,1–0,5 s en lugar de unos 3 s con `uiautomator`. Es **solo
lectura**:

- no toca, no escribe y no pide nada;
- no usa servicio de accesibilidad ni root;
- escucha solo en `127.0.0.1` del celular, con un token que cambia en cada inicio.

1. **Compilar.** Necesitas Android Studio (su JDK) y Gradle 9:

   ```powershell
   cd D:\YangoBridge\web\agent-android
   $env:JAVA_HOME = 'C:\Program Files\Android\Android Studio\jbr'
   gradle assembleDebug
   ```

   Si Gradle no encuentra el SDK, crea `local.properties` con `sdk.dir=` y la ruta del SDK de
   Android. Ese archivo no se sube.
2. **Resultado:** `agent-android\app\build\outputs\apk\debug\app-debug.apk`.
3. **Uso.** Está activado por defecto (para apagarlo: `$env:YANGO_AGENTE = 'no'`).
   - El servidor instala la APK si falta (en cada celular), la inicia al cotizar y la detiene
     antes de preparar.
   - Si la APK no existe o no se puede instalar, lo avisa **una vez** en la consola y en el
     registro, y sigue con ADB normal sin volver a intentarlo hasta reiniciar.
   - Si el agente falla durante una lectura, vuelve solo a ADB.

## Cómo cotizar, solicitar y seguir envíos

1. **Importar.** En **Importar pedidos JSON**, pega uno o varios pedidos y pulsa **Importar y
   comparar** (o `Enter`).
   - Se pregunta **dónde cotizar** (Yango, inDrive, Uber). Viene marcada tu última elección; la
     primera vez, solo Yango. Menos apps = respuesta más rápida.
2. **Cotizar.** El **Comparador de envíos** consulta los proveedores uno por uno en el celular.
   Las APIs se consultan en paralelo. Para cada proveedor muestra:
   - precio;
   - tipo: real, sugerido (inDrive) o estimado;
   - estado y antigüedad.

   La mejor opción se resalta. Otros controles:
   - **Detener** corta la cotización en curso.
   - **Cotizar de nuevo** la repite.
   - La pestaña **Envíos en auto** es el flujo aparte para autos.
3. **Enviar.** El operador pulsa **Enviar** en el proveedor que quiere y lo confirma.
   - Se guarda la elección con el precio de ese momento y la mejor opción.
   - En **Yango (moto)** se preparan los detalles en el celular: moto, destinatario **"Yo"** y
     los mensajes de recogida y de entrega.
   - En **inDrive** se escriben el teléfono del cliente (destinatario) y el comentario para el
     repartidor (mensaje de entrega, máx. 200 caracteres) en "Detalles de la solicitud".
   - Al final aparece la **última confirmación** con el precio real leído en el celular. Si se
     acepta, se pulsa **una sola vez** Pedir (Yango → estado *Solicitado*) u Ofrece tu precio
     (inDrive → estado *En revisión*, a confirmar en el celular). Si la ruta, el destinatario, los
     mensajes o el precio no coinciden, no se pulsa nada. Si se cancela, el formulario queda
     listo para pulsarlo a mano.
   - En **Uber (moto)** se elige Moto, se pulsa Siguiente y se escriben el nombre y teléfono del
     cliente (contacto de entrega) y los mensajes de entrega y de recogida (instrucciones). La
     última confirmación pulsa **Confirmar entrega** una vez (estado *En revisión*, a confirmar
     en el celular). Uber en auto: solo se guarda la elección.
   - **Envío forzado:** cualquier pedido "solo consulta" (completado, de prueba, entrega externa
     u otro motivo) muestra **Enviar (forzado)**. Al cotizar con Enter aparece **una** confirmación
     con los motivos ("¿Estás seguro?"); al pulsar Enviar, la confirmación de envío repite el aviso.
     Queda anotado como "forzado" en el historial. Solo se bloquea si en este sistema el pedido ya
     está Solicitado, En camino o Entregado (para no pedir dos veces) o tiene costo final.
   - También puedes abrir el pedido con **Ver QR de Yango** o **Copiar enlace**.
4. **Registro de precios.** En la tabla de registros, bajo **Comparar precios**, se ve la hora en
   que se generó el pedido y la hora y los precios de la última comparación (todo queda guardado).
5. **Solicitar a mano** (Uber en auto, o si se canceló la última confirmación): el operador pulsa el botón
   en la app y marca **Ya pedí el envío (Solicitado)** en el panel.
   - Con la API de Yango, **Enviar por Yango** crea el envío y muestra el precio ofertado.
   - El repartidor solo se busca cuando el operador lo confirma.
6. **Seguir.** Marca **Repartidor asignado (En camino)** y **Entregado** según avance.
   - **Volver a Pendiente** aparece en pedidos Solicitado o En revisión: úsalo solo si cancelaste
     la solicitud en la app; el pedido se puede cotizar y enviar de nuevo.
   - El panel avisa de cada cambio de estado y guarda el historial con fecha y hora.
   - Si pasan 5 minutos en Solicitado sin repartidor, el envío pasa a **En revisión** y se avisa.
   - Con la API, el estado real del repartidor se consulta cada 20 s.
7. **Cerrar.** En **Cierres e historial**:
   - consulta por fecha;
   - descarga CSV (Excel) o JSON con bitácora;
   - crea un respaldo SQLite manual.

   Los respaldos contienen datos de clientes: guárdalos en un lugar seguro.

## Limitaciones actuales

- **Pendiente de validar en el celular:** escritura de los dos campos en el A72 y el
  A26, cierre de anuncios reales de Yango, selector de dos celulares, enlaces cortos de Google
  Maps y la pantalla de Yango después de "Pedir" (para leer el enlace de seguimiento). El
  enlace de seguimiento se pega a mano hasta que se valide dónde lo muestra Yango.

- **Un celular, en serie.** Los proveedores del celular se cotizan uno tras otro. Tiempos medidos
  por proveedor:

  | Proveedor | Con ADB | Con Delivery Agent |
  |---|---|---|
  | Yango | 11–20 s | ~7,5 s |
  | Uber | 21–34 s (71 s el 25/12/2026) | 19 s (4 s con la ruta ya puesta) |
  | inDrive | 28–40 s | 9–15 s |

- **El celular no debe usarse a mano** durante la cotización o la preparación.
- **Uber tras "Confirmar entrega":** la pantalla siguiente aún no está validada; el pedido queda
  **En revisión** hasta que el operador confirma en el celular. El método de pago es el que tenga
  la cuenta de Uber (el sistema no lo cambia).
- **inDrive tras "Ofrece tu precio":** la pantalla siguiente aún no está validada. Por eso el
  pedido queda **En revisión** hasta que el operador confirma en el celular.
- **inDrive** muestra un precio **sugerido** ("desde"); el precio final depende de las ofertas.
  - La **entrega** se fija por **coordenadas** (enlace `geo:`): no se busca ni se escribe.
  - La **recogida** se busca por texto. El sistema recuerda la búsqueda que funcionó para cada
    sucursal en `D:\YangoBridge\database\indrive-recogidas.json`. Si inDrive no muestra
    resultados, repite la búsqueda una vez y, si no, cierra el buscador e informa qué vio.
  - Una recogida "parecida" (p. ej. "Avenida Busch 6" para "Avenida German Busch 6") se acepta si
    el mapa la confirma o, si el mapa no se ve, si coincide el número y está en la ciudad de trabajo.
  - A veces inDrive no recalcula el precio al cambiar la recogida: el sistema lo detecta y vuelve a
    elegirla. Si el precio sigue igual, se muestra con un aviso para verificarlo en la app.
  - Se puede cotizar solo inDrive: usa la última ruta que leyó Yango para ese pedido.
- **Uber Envíos** a veces no ofrece entrega, por ejemplo de noche. El comparador lo informa en
  lugar de esperar.
- **Cambios en las apps.** Si una app cambia su pantalla, el sistema se detiene ante lo que no
  reconoce y deja el paso al operador. Puede requerir ajustar el adaptador.
- **Delivery Agent** está activado por defecto (si falla, vuelve a ADB). Falta validarlo con Uber de día y
  probar el detector con un toque real en el celular.
- **API de Yango Delivery:** la creación y el seguimiento de envíos están implementados, pero no
  se han validado con una cuenta real.
- **Solo Windows.** La lectura de mapas de Uber usa el OCR de Windows.
- **Celular de pruebas.** Validado en un Samsung Galaxy A72. En otro modelo, verifica cada proveedor antes de usarlo en operación.
