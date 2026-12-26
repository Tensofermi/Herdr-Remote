package com.example.claudedeck

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DefaultRouteTest {
  @Test fun wifiToCellularIgnoresLateWifiLoss() {
    val route = DefaultRoute("wifi")
    assertFalse(route.available("wifi"))
    assertTrue(route.available("cellular"))
    assertFalse(route.lost("wifi"))
    assertFalse(route.available("cellular"))
    assertTrue(route.lost("cellular"))
    assertFalse(route.lost("cellular"))
    assertTrue(route.available("cellular"))
  }

  @Test fun airplaneModeAndColdStart() {
    val route = DefaultRoute<String>(null)
    assertFalse(route.lost("wifi"))
    assertTrue(route.available("wifi"))
    assertTrue(route.lost("wifi"))
    assertTrue(route.available("mobile"))
  }
}
