# Delivery Bridge Bolivia

Panel web local para cotizar, preparar y seguir **envíos de paquetes en moto** (y en auto, como
flujo aparte) en **Yango**, **Uber Envíos** e **inDrive Entregas**. Usa las cuentas personales de
cada app en un celular Android conectado por USB.

Versión vigente: **0.6.0**.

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
  - al final, una **última confirmación** con el precio real; solo si el operador acepta se
    pulsa Pedir (Yango) u Ofrece tu precio (inDrive), una sola vez.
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

El sistema **nunca solicita un repartidor por su cuenta**. Al pulsar **Enviar**, Yango e inDrive
quedan preparados y el panel pide una **última confirmación con el precio real**; solo entonces se
pulsa una vez Pedir (Yango) u Ofrece tu precio (inDrive), y solo si la pantalla coincide con lo
confirmado. Uber (Siguiente) y la confirmación por API siguen siendo manuales.

## Novedades de la versión 0.6.0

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

## Novedades de la versión 0.5.2

- **Envío real con confirmación final:** Enviar prepara la app y pide la última confirmación con
  el precio leído en el celular. Yango: si aparece "Sin número de apartamento", se pulsa
  "Continuar sin número". La pantalla posterior se guarda en `diagnosticos\`.
- **Envío forzado** de cualquier pedido importado (completado, prueba…), con una confirmación.
- **Volver a Pendiente:** tras cancelar una solicitud en la app, el pedido se puede enviar de nuevo.
- **inDrive más rápido y estable:** entrega por coordenadas (enlace `geo:`), recogidas aprendidas
  por sucursal, descarte de otras localidades, segunda búsqueda si inDrive no responde, cierre del
  buscador al rendirse y detección de precio desactualizado.
- **Diálogo "¿Dónde quieres cotizar?"** (Yango, inDrive, Uber) que recuerda la última elección.
- **Delivery Agent encendido por defecto**, registro de la automatización, reconexión USB y
  registro de precios por pedido.

## Tecnologías

| Componente | Tecnología |
|---|---|
| Servidor | Node.js ≥ 22.13 (módulos nativos, `node:sqlite`), **sin dependencias npm** |
| Interfaz | HTML, CSS y JavaScript sin frameworks (`public/`) |
| Base de datos | SQLite (archivo local) |
| Control del celular | ADB (Android Platform Tools) y `uiautomator` |
| Lectura de mapas (Uber) | OCR incluido en Windows 10/11 (`tools/ocr.ps1`) |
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

| Archivo o carpeta | Función |
|---|---|
| `server.cjs` | Servidor HTTP y API. Su cabecera documenta todas las rutas. |
| `importer.cjs` | Lectura, normalización y elegibilidad de los pedidos. |
| `quotes.cjs`, `providers/` | Comparador y proveedores: Yango, Uber, inDrive, API de Yango y estimación interna. |
| `yango-ui.cjs`, `yango-details.cjs`, `android-ui.cjs` | Lectura de pantalla, preparación del formulario de Yango y pulsación de Pedir tras la confirmación. |
| `yango-envios.cjs` | Envíos por la API oficial de Yango (opcional). |
| `order-log.cjs`, `reports.cjs` | Historial, vigilante de 5 minutos, bitácora, cierres, CSV y respaldos. |
| `touch-guard.cjs` | Detector de uso manual del celular. |
| `agent.cjs`, `agent-android/` | Conexión con Delivery Agent y su código Kotlin. |
| `adb.cjs`, `ocr.cjs`, `tools/ocr.ps1` | ADB con tiempo límite y reconexión, y OCR de Windows. |
| `automation-log.cjs` | Registro de la automatización (comandos y proveedores, sin datos personales). |
| `operations.cjs` | Registro de operaciones y precios por etapa, y enlaces de seguimiento. |
| `diagnostico.cjs` | Medición de tiempos en el celular real. |
| `ejemplos/` | Plantilla de configuración de la API de Yango. |
| `postman/` | Colección para probar la API oficial de Yango a mano (sin token). |
| `test-*.cjs`, `fixtures/` | Pruebas automáticas con pantallas reales anonimizadas (`test-envio.cjs`: envío en inDrive). |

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
   Get-ChildItem test-*.cjs | ForEach-Object { node $_.Name }
   ```

   Cada prueba imprime una línea con **OK**. No usan el celular ni la base real.

### Actualizar a una versión nueva

1. Detén el servidor (`Ctrl+C`).
2. En `D:\YangoBridge\web`: `git pull` (o reemplaza la carpeta por la nueva copia).
3. Si cambió `agent-android\`, vuelve a compilar la APK y desinstala la anterior del celular:
   `adb uninstall bo.deliverybridge.agent` (el servidor instala la nueva al cotizar).
4. Ejecuta las pruebas (paso 6) y vuelve a iniciar con `node server.cjs`.

La base de datos, los respaldos y los registros (`D:\YangoBridge\database`, `backups`, `logs`)
no se tocan al actualizar; las tablas nuevas se crean solas.

### API de Yango Delivery (opcional)

1. Copia `ejemplos\yango-api.ejemplo.json` a `D:\YangoBridge\config\yango-api.json`.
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

- `node diagnostico.cjs apps | yango | lote` mide tiempos en el celular real.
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
   - En **Uber** solo se guarda la elección: el envío se completa en su app.
   - **Envío forzado:** cualquier pedido "solo consulta" (completado, de prueba, entrega externa
     u otro motivo) muestra **Enviar (forzado)**. Al cotizar con Enter aparece **una** confirmación
     con los motivos ("¿Estás seguro?"); al pulsar Enviar, la confirmación de envío repite el aviso.
     Queda anotado como "forzado" en el historial. Solo se bloquea si en este sistema el pedido ya
     está Solicitado, En camino o Entregado (para no pedir dos veces) o tiene costo final.
   - También puedes abrir el pedido con **Ver QR de Yango** o **Copiar enlace**.
4. **Registro de precios.** En la tabla de registros, bajo **Comparar precios**, se ve la hora en
   que se generó el pedido y la hora y los precios de la última comparación (todo queda guardado).
5. **Solicitar a mano** (Uber, o si se canceló la última confirmación): el operador pulsa el botón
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

- **Pendiente de validar en el celular (v0.6.0):** escritura de los dos campos en el A72 y el
  A26, cierre de anuncios reales de Yango, selector de dos celulares, enlaces cortos de Google
  Maps y la pantalla de Yango después de "Pedir" (para leer el enlace de seguimiento). El
  enlace de seguimiento se pega a mano hasta que se valide dónde lo muestra Yango.

- **Un celular, en serie.** Los proveedores del celular se cotizan uno tras otro. Tiempos medidos
  por proveedor:

  | Proveedor | Con ADB | Con Delivery Agent |
  |---|---|---|
  | Yango | 11–20 s | ~7,5 s |
  | Uber | 21–34 s | 12–19 s |
  | inDrive | 28–40 s | 9–15 s |

- **El celular no debe usarse a mano** durante la cotización o la preparación.
- **Envío automático solo en Yango e inDrive.** Uber se cotiza y el operador completa el pedido en
  la app.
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
