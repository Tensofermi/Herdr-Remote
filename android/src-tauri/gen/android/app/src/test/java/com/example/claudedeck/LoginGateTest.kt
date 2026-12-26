package com.example.claudedeck

import org.junit.Assert.*
import org.junit.Test

class LoginGateTest {
  private var now = 0L
  private val gate = LoginGate({ now }, timeoutMs = 100)

  @Test fun oneApprovalDoesNotCoverAnotherLoginOrTest() {
    val test = gate.begin(0)!!
    assertNull(gate.begin(1))
    gate.finish(test, "")
    assertEquals("", gate.await(test))
    assertNotEquals("", gate.await(test))

    val login = gate.begin(1)!!
    gate.finish(test, "")
    assertTrue(gate.waiting(login))
    gate.finish(login, "cancel")
    gate.finish(login, "")
    assertEquals("cancel", gate.await(login))
    assertTrue(gate.waiting(gate.begin(0)!!))
  }

  @Test fun cancelledAndLatePromptsCannotReleaseCredentials() {
    val login = gate.begin(5)!!
    gate.close(4)
    assertTrue(gate.waiting(login))
    gate.close(5)
    gate.finish(login, "")
    assertNotEquals("", gate.await(login))
    assertNull(gate.begin(5))
    val next = gate.begin(6)!!
    gate.finish(login, "")
    assertTrue(gate.waiting(next))
    gate.finish(next, "")
    gate.close(6)
    assertNotEquals("", gate.await(next))
  }

  @Test fun timeoutDiscardsEvenAQueuedSuccess() {
    val expired = gate.begin(1)!!
    now = 100L
    gate.finish(expired, "")
    assertNotEquals("", gate.await(expired))
    val queued = gate.begin(2)!!
    gate.finish(queued, "")
    now = 201L
    assertNotEquals("", gate.await(queued))
    assertTrue(gate.waiting(gate.begin(3)!!))
  }

  @Test fun closingAnOldTerminalDoesNotApproveOrRejectTheCurrentTest() {
    val test = gate.begin(0)!!
    gate.close(99)
    assertTrue(gate.waiting(test))
    gate.finish(test, "background")
    assertEquals("background", gate.await(test))
    assertNull(gate.begin(98))
    assertNotNull(gate.begin(100))
  }
}
