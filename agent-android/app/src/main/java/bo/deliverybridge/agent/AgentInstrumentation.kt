package bo.deliverybridge.agent

/*
 * ============================================================================
 *  DELIVERY AGENT — LECTOR DE PANTALLA (solo lectura)
 * ============================================================================
 *  Qué hace:
 *   - Lee el árbol de la pantalla del celular (lo mismo que `uiautomator dump`)
 *     en milisegundos, sin arrancar un proceso nuevo en cada lectura.
 *   - Lo entrega en el MISMO formato XML que `uiautomator dump`, para que el
 *     bridge (Node) use sus clasificadores actuales sin cambios.
 *
 *  Qué NO hace (a propósito):
 *   - No toca, no escribe, no abre apps, no pulsa botones. SOLO LEE.
 *   - No usa servicio de accesibilidad ni root: corre como "instrumentación"
 *     (`am instrument`) lanzada desde la PC por USB; al desconectar o cerrar
 *     el bridge, se detiene.
 *   - No guarda nada en el celular ni envía datos fuera.
 *
 *  Seguridad:
 *   - Servidor HTTP solo en 127.0.0.1 del celular (la PC llega con
 *     `adb forward`); ninguna otra máquina de la red puede conectarse.
 *   - Token aleatorio que la PC genera en cada arranque (`-e token ...`);
 *     sin el token responde 403.
 *
 *  Rutas:
 *   GET /ping                      → {"ok":true,"version":"…"}
 *   GET /tree?quiet=300&max=1500   → XML de todas las ventanas. Antes espera
 *                                    a que la pantalla esté quieta `quiet` ms
 *                                    (máximo `max` ms; los mapas nunca se
 *                                    quedan quietos y por eso hay límite).
 *   GET /fg                        → paquete de la app de la ventana activa
 * ============================================================================
 */

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.Instrumentation
import android.app.UiAutomation
import android.graphics.Rect
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import android.view.accessibility.AccessibilityNodeInfo
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest

private const val TAG = "DeliveryAgent"
private const val VERSION = "0.1.0"

class AgentInstrumentation : Instrumentation() {
    private var token = ""
    private var port = 28734

    /** Momento del último cambio de pantalla (para esperar a que esté quieta). */
    @Volatile
    private var lastEventAt = 0L

    // -------------------------------------------------------------------------
    // 1. ARRANQUE
    // -------------------------------------------------------------------------

    override fun onCreate(arguments: Bundle?) {
        super.onCreate(arguments)
        token = arguments?.getString("token").orEmpty()
        port = arguments?.getString("port")?.toIntOrNull() ?: port
        start() // ejecuta onStart() en un hilo propio
    }

    override fun onStart() {
        if (token.length < 16) {
            Log.e(TAG, "Falta el token (-e token ...): no se abre el servidor.")
            finish(1, Bundle())
            return
        }
        val ua = uiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
        // Mismos datos que uiautomator: vistas no "importantes" e identificadores.
        val info = ua.serviceInfo
        info.flags = info.flags or
            AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS or
            AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS or
            AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
        ua.serviceInfo = info
        ua.setOnAccessibilityEventListener { lastEventAt = SystemClock.uptimeMillis() }

        Log.i(TAG, "Delivery Agent $VERSION escuchando en 127.0.0.1:$port")
        try {
            serve(ua)
        } catch (e: Exception) {
            Log.e(TAG, "Servidor detenido: ${e.message}")
        }
        finish(0, Bundle())
    }

    private fun uiAutomation(flags: Int): UiAutomation = getUiAutomation(flags)

    // -------------------------------------------------------------------------
    // 2. SERVIDOR HTTP MÍNIMO (una petición a la vez, solo 127.0.0.1)
    // -------------------------------------------------------------------------

    private fun serve(ua: UiAutomation) {
        ServerSocket(port, 4, InetAddress.getByName("127.0.0.1")).use { server ->
            while (true) {
                val socket = server.accept()
                try {
                    handle(socket, ua)
                } catch (e: Exception) {
                    Log.w(TAG, "Petición fallida: ${e.message}")
                } finally {
                    socket.close()
                }
            }
        }
    }

    private fun handle(socket: Socket, ua: UiAutomation) {
        socket.soTimeout = 5000
        val reader = BufferedReader(InputStreamReader(socket.getInputStream(), Charsets.UTF_8))
        val requestLine = reader.readLine() ?: return
        val headers = HashMap<String, String>()
        while (true) {
            val line = reader.readLine() ?: break
            if (line.isEmpty()) break
            val i = line.indexOf(':')
            if (i > 0) headers[line.substring(0, i).trim().lowercase()] = line.substring(i + 1).trim()
        }
        val target = requestLine.split(' ').getOrNull(1) ?: "/"
        val path = target.substringBefore('?')
        val query = parseQuery(target.substringAfter('?', ""))

        if (!sameToken(headers["x-agent-token"].orEmpty())) {
            return reply(socket, 403, "text/plain", "Token invalido")
        }
        when (path) {
            "/ping" -> reply(socket, 200, "application/json", """{"ok":true,"version":"$VERSION"}""")
            "/fg" -> reply(socket, 200, "text/plain", ua.rootInActiveWindow?.packageName?.toString().orEmpty())
            "/tree" -> {
                val t0 = SystemClock.uptimeMillis()
                val waited = waitQuiet(
                    query["quiet"]?.toLongOrNull() ?: 300L,
                    query["max"]?.toLongOrNull() ?: 1500L
                )
                val t1 = SystemClock.uptimeMillis()
                val xml = dumpWindows(ua)
                val extra = mapOf(
                    "X-Wait-Ms" to (t1 - t0).toString(),
                    "X-Dump-Ms" to (SystemClock.uptimeMillis() - t1).toString(),
                    "X-Quiet" to waited.toString()
                )
                reply(socket, 200, "text/xml; charset=utf-8", xml, extra)
            }
            else -> reply(socket, 404, "text/plain", "No encontrado")
        }
    }

    /** Comparación del token en tiempo constante. */
    private fun sameToken(given: String): Boolean =
        MessageDigest.isEqual(given.toByteArray(), token.toByteArray())

    private fun parseQuery(q: String): Map<String, String> =
        q.split('&').filter { it.contains('=') }.associate { it.substringBefore('=') to it.substringAfter('=') }

    private fun reply(
        socket: Socket,
        code: Int,
        type: String,
        body: String,
        extra: Map<String, String> = emptyMap()
    ) {
        val bytes = body.toByteArray(Charsets.UTF_8)
        val head = StringBuilder()
            .append("HTTP/1.1 $code ${if (code == 200) "OK" else "Error"}\r\n")
            .append("Content-Type: $type\r\n")
            .append("Content-Length: ${bytes.size}\r\n")
            .append("Connection: close\r\n")
        extra.forEach { (k, v) -> head.append("$k: $v\r\n") }
        head.append("\r\n")
        val out = socket.getOutputStream()
        out.write(head.toString().toByteArray(Charsets.UTF_8))
        out.write(bytes)
        out.flush()
    }

    // -------------------------------------------------------------------------
    // 3. ESPERAR A QUE LA PANTALLA ESTÉ QUIETA
    // -------------------------------------------------------------------------

    /**
     * Espera hasta que pasen `quietMs` sin cambios en la pantalla, como máximo
     * `maxMs`. Devuelve true si se quedó quieta, false si se agotó el tiempo
     * (p. ej. un mapa animado). Igual se lee la pantalla en ambos casos.
     */
    private fun waitQuiet(quietMs: Long, maxMs: Long): Boolean {
        val deadline = SystemClock.uptimeMillis() + maxMs
        while (true) {
            val now = SystemClock.uptimeMillis()
            if (now - lastEventAt >= quietMs) return true
            if (now >= deadline) return false
            SystemClock.sleep(minOf(50L, deadline - now))
        }
    }

    // -------------------------------------------------------------------------
    // 4. ÁRBOL DE PANTALLA EN FORMATO "uiautomator dump"
    // -------------------------------------------------------------------------

    private fun dumpWindows(ua: UiAutomation): String {
        val sb = StringBuilder(64 * 1024)
        sb.append("<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation=\"0\">")
        val roots = ua.windows.mapNotNull { it.root }.ifEmpty { listOfNotNull(ua.rootInActiveWindow) }
        roots.forEachIndexed { i, root -> dumpNode(root, i, sb) }
        sb.append("</hierarchy>")
        return sb.toString()
    }

    /**
     * Igual que AccessibilityNodeInfoDumper de uiautomator: solo nodos visibles,
     * con una excepción (ver keepHidden).
     */
    private fun dumpNode(n: AccessibilityNodeInfo, index: Int, sb: StringBuilder) {
        val r = Rect()
        n.getBoundsInScreen(r)
        sb.append("<node")
        attr(sb, "index", index.toString())
        attr(sb, "text", clean(n.text))
        attr(sb, "resource-id", n.viewIdResourceName.orEmpty())
        attr(sb, "class", n.className?.toString().orEmpty())
        attr(sb, "package", n.packageName?.toString().orEmpty())
        attr(sb, "content-desc", clean(n.contentDescription))
        attr(sb, "checkable", n.isCheckable.toString())
        attr(sb, "checked", n.isChecked.toString())
        attr(sb, "clickable", n.isClickable.toString())
        attr(sb, "enabled", n.isEnabled.toString())
        attr(sb, "focusable", n.isFocusable.toString())
        attr(sb, "focused", n.isFocused.toString())
        attr(sb, "scrollable", n.isScrollable.toString())
        attr(sb, "long-clickable", n.isLongClickable.toString())
        attr(sb, "password", n.isPassword.toString())
        attr(sb, "selected", n.isSelected.toString())
        attr(sb, "bounds", "[${r.left},${r.top}][${r.right},${r.bottom}]")
        sb.append(">")
        for (i in 0 until n.childCount) {
            val child = n.getChild(i) ?: continue
            if (child.isVisibleToUser || keepHidden(child)) dumpNode(child, i, sb)
        }
        sb.append("</node>")
    }

    /**
     * Nodo hoja que Android marca "no visible" pero está (al menos en parte)
     * dentro de la pantalla. Caso real (17/12/2026): el marcador A del mapa de
     * inDrive quedó recortado bajo la barra de estado; uiautomator lo incluye y
     * el agente no, y sin él no se puede verificar la ruta. Solo hojas con
     * descripción o texto, para no sumar contenedores ocultos.
     */
    private fun keepHidden(n: AccessibilityNodeInfo): Boolean {
        if (n.childCount > 0) return false
        if (n.contentDescription.isNullOrEmpty() && n.text.isNullOrEmpty()) return false
        val r = Rect()
        n.getBoundsInScreen(r)
        val dm = context.resources.displayMetrics
        return !r.isEmpty && r.right > 0 && r.bottom > 0 && r.left < dm.widthPixels && r.top < dm.heightPixels
    }

    private fun attr(sb: StringBuilder, name: String, value: String) {
        sb.append(' ').append(name).append("=\"")
        for (c in value) {
            when (c) {
                '&' -> sb.append("&amp;")
                '<' -> sb.append("&lt;")
                '>' -> sb.append("&gt;")
                '"' -> sb.append("&quot;")
                '\'' -> sb.append("&apos;")
                else -> sb.append(c)
            }
        }
        sb.append('"')
    }

    /** Texto sin caracteres de control (como uiautomator). */
    private fun clean(s: CharSequence?): String =
        s?.toString()?.filter { it == '\n' || it == '\t' || it >= ' ' }.orEmpty()
}
