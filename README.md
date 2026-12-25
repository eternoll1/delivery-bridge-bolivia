# Delivery Bridge Bolivia

Panel web local para **cotizar, comparar, solicitar y seguir envíos de paquetes** en
**Yango**, **Uber Envíos** e **inDrive Entregas** desde un solo lugar, usando las cuentas
personales de cada app en un celular Android conectado por USB.

![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.13-339933?logo=nodedotjs&logoColor=white)
![Sin dependencias](https://img.shields.io/badge/dependencias%20npm-0-blue)
![SQLite](https://img.shields.io/badge/SQLite-node%3Asqlite-003B57?logo=sqlite&logoColor=white)
![Android](https://img.shields.io/badge/Android-ADB-3DDC84?logo=android&logoColor=white)
![Windows](https://img.shields.io/badge/Windows-10%2F11-0078D6?logo=windows&logoColor=white)

Versión **0.7.0** · Moto por defecto; auto como flujo aparte.

---

## Funciones

| | |
|---|---|
| **Importar pedidos** | JSON de SAP, QPOS y Motoclick, uno o por lotes. También un pedido rápido con coordenadas (`-17.78, -63.18`) o un enlace de Google Maps, largo o corto. Normaliza los datos, detecta duplicados y separa los pedidos enviables de los de solo consulta. |
| **Comparar precios** | Lee el precio real de cada app en el celular, marca la mejor opción y guarda la elección del operador. |
| **Enviar** | Prepara el envío en la app elegida (destinatario, teléfono y mensajes de recogida y entrega) y lo solicita **solo tras una última confirmación con el precio real**. |
| **Seguir** | Estados Solicitado, En camino, Entregado, Cancelado y En revisión, con aviso a los 5 minutos sin repartidor y enlace de seguimiento. |
| **Registrar** | Historial, registro de operaciones y precios por etapa, cierres por fecha, exportación CSV y JSON, y respaldo SQLite diario. |
| **Varios celulares** | Selector de celular en uso, con errores de ADB claros. |

### Qué hace en cada app

| App | Cotiza | Prepara | Botón que pulsa tras la confirmación |
|---|---|---|---|
| **Yango** | Moto y auto | Moto, destinatario "Yo" y mensajes de recogida y entrega | **Pedir** |
| **Uber Envíos** | Moto y auto, por coordenadas | Moto, nombre y teléfono del cliente, instrucciones | **Confirmar entrega** |
| **inDrive Entregas** | Precio sugerido | Teléfono del cliente y comentario | **Ofrece tu precio** |

> **Seguridad:** el sistema nunca solicita un repartidor por su cuenta. Pulsa el botón final
> **una sola vez**, y solo si la ruta, el destinatario, los mensajes y el precio en pantalla
> coinciden con lo confirmado. No cambia los métodos de pago ni modifica las apps (sin root).

---

## Instalación (Windows)

1. Instala **Node.js 22.13 o superior** ([nodejs.org](https://nodejs.org)).
2. Descarga **Android Platform Tools** y deja `adb.exe` en
   `D:\YangoBridge\android-sdk\platform-tools\` (u otra ruta indicada en `YANGO_ADB`).
3. Clona el repositorio:

   ```powershell
   git clone https://github.com/eternoll1/delivery-bridge-bolivia.git D:\YangoBridge\web
   ```

4. Comprueba que todo funcione (no hace falta `npm install`):

   ```powershell
   cd D:\YangoBridge\web
   node verificar.cjs
   ```

### Iniciar

```powershell
cd D:\YangoBridge\web
node server.cjs
```

Abre **http://127.0.0.1:3000**. El panel solo acepta conexiones del mismo equipo, con un token
de sesión que cambia en cada arranque.

### Actualizar

```powershell
cd D:\YangoBridge\web
git pull
node verificar.cjs
node server.cjs
```

La base de datos, los respaldos y los registros están fuera de `web\` y no se tocan al
actualizar.

---

## Configurar el celular

1. Activa **Depuración USB** (Opciones de desarrollador), conecta el cable y acepta la huella
   del equipo. `adb devices` debe mostrar el celular como `device`.
2. Instala **Yango**, **Uber** e **inDrive** con tus cuentas personales y sus métodos de pago.
3. Mantén la pantalla desbloqueada y encendida mientras se cotiza.
4. No uses el celular durante una cotización: el detector de uso manual la detiene.

### Delivery Agent (recomendado)

Es una APK auxiliar **de solo lectura** que lee la pantalla en 0,1–0,5 s en lugar de unos 3 s.
No toca nada, no usa accesibilidad ni root y solo escucha en `127.0.0.1` del celular.

```powershell
cd D:\YangoBridge\web\agent-android
$env:JAVA_HOME = 'C:\Program Files\Android\Android Studio\jbr'
gradle assembleDebug
```

El servidor la instala y la usa sola. Si no está compilada, sigue funcionando con ADB normal.

---

## Uso

1. **Importar:** pega el JSON del pedido o usa *Pedido por coordenadas o enlace de Google Maps*.
2. **Comparar:** elige dónde cotizar (Yango, Uber, inDrive) y espera los precios.
3. **Enviar:** pulsa **Enviar** en el proveedor elegido. El sistema prepara la app y te pide la
   **última confirmación** con el precio real.
4. **Seguir:** marca En camino y Entregado. Usa **Volver a Pendiente** si cancelaste en la app.
5. **Cerrar:** en *Cierres e historial*, descarga CSV o JSON o crea un respaldo.

**Envío forzado:** un pedido completado, de prueba o con otro motivo puede enviarse igual con
una confirmación que muestra los motivos. Queda anotado como "forzado".

### Tiempos medidos (Samsung A72, con Delivery Agent)

| Proveedor | Cotizar | Con la ruta ya cargada |
|---|---|---|
| Yango | ~7,5 s | — |
| Uber | ~19 s | ~4 s |
| inDrive | 9–15 s | — |

---

## Variables de entorno (opcionales)

| Variable | Por defecto | Uso |
|---|---|---|
| `YANGO_DEVICE` | el elegido en el panel | Serial del celular (`adb devices`). |
| `YANGO_ADB` | `..\android-sdk\platform-tools\adb.exe` | Ruta de `adb.exe`. |
| `YANGO_AGENTE` | encendido | `no`: sin Delivery Agent. |
| `YANGO_DETECTOR` | encendido | `off`: sin detector de uso manual. |
| `YANGO_MODO` | rápido | `seguro`: lecturas más lentas y conservadoras. |
| `YANGO_TARIFF_CLASS` | `courier` | Abre Yango directo en Envíos (`off` para no forzarlo). |
| `YANGO_MINUTOS_REVISION` | `5` | Minutos sin repartidor antes de "En revisión". |
| `YANGO_CIUDAD` | `Santa Cruz de la Sierra` | inDrive descarta resultados de otras localidades. |

**API de Yango Delivery (opcional, requiere cuenta de empresa):** copia
`docs\yango-api.ejemplo.json` a `D:\YangoBridge\config\yango-api.json` y escribe el token. El
token nunca se guarda en la base, en los registros ni en el navegador.

---

## Estructura

```
D:\YangoBridge\
├─ web\                  este repositorio
│  ├─ server.cjs         servidor y API
│  ├─ verificar.cjs      verificaciones automáticas (node verificar.cjs)
│  ├─ public\            panel web
│  ├─ src\
│  │  ├─ core\           pedidos, comparador, historial, cierres, operaciones
│  │  ├─ android\        ADB, Delivery Agent, detector de uso manual, OCR
│  │  ├─ yango\          automatización de Yango y API de Yango
│  │  └─ providers\      adaptadores de Yango, Uber, inDrive y estimación
│  ├─ verificacion\      verificaciones con pantallas reales anonimizadas
│  ├─ agent-android\     código del Delivery Agent (Kotlin)
│  └─ docs\              plantilla de configuración de la API de Yango
├─ android-sdk\          platform-tools (adb.exe)
├─ database\             base SQLite (se crea sola)
├─ backups\  logs\  diagnosticos\  config\
```

Los datos, secretos y registros viven **fuera** de `web\` y nunca se suben (`.gitignore`).

**Tecnología:** Node.js con `node:sqlite` y sin dependencias npm, HTML/CSS/JavaScript sin
frameworks, SQLite, ADB y `uiautomator`, y el OCR de Windows como respaldo para Uber.

---

## Limitaciones

- Un celular a la vez: los proveedores se cotizan uno tras otro.
- La pantalla que muestran inDrive y Uber después del botón final todavía no está validada. Por
  eso el pedido queda **En revisión** hasta que lo confirmes en el celular.
- inDrive muestra un precio **sugerido**: el final depende de las ofertas.
- Uber Envíos a veces no ofrece entrega (por ejemplo, de noche); el comparador lo avisa.
- Si una app cambia su pantalla, el sistema se detiene ante lo que no reconoce y deja el paso
  al operador.
- Solo Windows (OCR de Windows). Validado en Samsung Galaxy A72; en otros modelos, verifica cada
  proveedor antes de usarlo en operación.

---

Herramienta independiente, sin afiliación con Yango, Uber ni inDrive. Cada envío se paga con la
cuenta personal del operador en la app correspondiente.
