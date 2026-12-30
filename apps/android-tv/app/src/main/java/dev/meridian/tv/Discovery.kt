package dev.meridian.tv

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Handler
import android.os.Looper
import java.net.Inet4Address
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.callbackFlow

data class Nearby(val name: String, val address: String)

@Suppress("DEPRECATION")
fun nearbyHosts(context: Context) = callbackFlow {
    val nsd = context.getSystemService(NsdManager::class.java)
    val main = Handler(Looper.getMainLooper())
    val pending = linkedMapOf<String, NsdServiceInfo>()
    val found = linkedMapOf<String, Nearby>()
    val visible = mutableSetOf<String>()
    var resolving = false
    var stopped = false

    // Older Android releases allow a single concurrent NSD resolution.
    fun next() {
        if (resolving || stopped || pending.isEmpty()) return
        val info = pending.remove(pending.keys.first()) ?: return
        resolving = true
        fun complete(result: NsdServiceInfo?) {
            main.post {
                if (stopped) return@post
                resolving = false
                if (result != null && info.serviceName in visible) {
                    val ip = result.host as? Inet4Address
                    val address =
                        ip?.hostAddress?.let {
                            runCatching { lanOrigin("$it:" + result.port) }.getOrNull()
                        }
                    if (address != null && !ip.isLoopbackAddress) {
                        found[info.serviceName] = Nearby(info.serviceName, address)
                        trySend(found.values.distinctBy { it.address })
                    }
                }
                next()
            }
        }
        try {
            nsd.resolveService(
                info,
                object : NsdManager.ResolveListener {
                    override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) =
                        complete(null)

                    override fun onServiceResolved(serviceInfo: NsdServiceInfo) =
                        complete(serviceInfo)
                },
            )
        } catch (_: RuntimeException) {
            complete(null)
        }
    }

    val listener =
        object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(type: String) = Unit

            override fun onDiscoveryStopped(type: String) = Unit

            override fun onStartDiscoveryFailed(type: String, code: Int) {
                close()
            }

            override fun onStopDiscoveryFailed(type: String, code: Int) = Unit

            override fun onServiceFound(info: NsdServiceInfo) {
                main.post {
                    if (!stopped && visible.size < 32 && visible.add(info.serviceName)) {
                        pending[info.serviceName] = info
                        next()
                    }
                }
            }

            override fun onServiceLost(info: NsdServiceInfo) {
                main.post {
                    visible.remove(info.serviceName)
                    pending.remove(info.serviceName)
                    found.remove(info.serviceName)
                    trySend(found.values.distinctBy { it.address })
                }
            }
        }
    try {
        nsd.discoverServices("_meridian._tcp.", NsdManager.PROTOCOL_DNS_SD, listener)
    } catch (_: RuntimeException) {
        close()
    }
    awaitClose {
        main.post {
            stopped = true
            runCatching { nsd.stopServiceDiscovery(listener) }
        }
    }
}
