package `in`.kadamxerox.cash

import java.util.Collections

object CashAlertState {
    @Volatile
    var isForeground: Boolean = false

    val seenPending: MutableSet<String> = Collections.synchronizedSet(HashSet())
    val seenStarted: MutableSet<String> = Collections.synchronizedSet(HashSet())
    val seenReady: MutableSet<String> = Collections.synchronizedSet(HashSet())
}
