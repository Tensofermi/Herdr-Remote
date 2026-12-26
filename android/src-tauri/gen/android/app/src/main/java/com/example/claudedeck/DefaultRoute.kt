package com.example.claudedeck

// Accessed only from ConnectivityManager's callback thread. Ignore the initial
// snapshot, duplicate reports and a late loss of the previous default network.
internal class DefaultRoute<T : Any>(private var current: T?) {
  fun available(network: T): Boolean {
    if (network == current) return false
    current = network
    return true
  }

  fun lost(network: T): Boolean {
    if (network != current) return false
    current = null
    return true
  }
}
