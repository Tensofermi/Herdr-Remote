package com.example.claudedeck

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** One native SSH operation per prompt. A callback can only resolve its own ticket. */
internal class LoginGate(private val now: () -> Long, private val timeoutMs: Long = 60_000L) {
  class Ticket(val generation: Long, val deadline: Long) {
    internal val done = CountDownLatch(1)
    internal var result: String? = null
  }

  private var active: Ticket? = null
  private var closed = 0L

  @Synchronized fun begin(generation: Long): Ticket? {
    // Generation zero is reserved for an independent connection test.
    if (active != null || (generation != 0L && generation <= closed)) return null
    return Ticket(generation, now() + timeoutMs).also { active = it }
  }

  @Synchronized fun waiting(ticket: Ticket) =
    ticket === active && ticket.result == null && now() < ticket.deadline

  @Synchronized fun finish(ticket: Ticket, error: String) {
    if (!waiting(ticket)) return
    ticket.result = error
    ticket.done.countDown()
  }

  @Synchronized fun close(generation: Long) {
    if (generation <= 0L) return
    closed = maxOf(closed, generation)
    active?.takeIf { it.generation in 1..closed }?.let { ticket ->
      ticket.result = "连接已取消"
      ticket.done.countDown()
    }
  }

  /** Called on a blocking worker, never on the Activity or WebView thread. */
  fun await(ticket: Ticket): String {
    val completed = try {
      ticket.done.await((ticket.deadline - now()).coerceAtLeast(0L), TimeUnit.MILLISECONDS)
    } catch (_: InterruptedException) {
      Thread.currentThread().interrupt()
      false
    }
    return synchronized(this) {
      if (active !== ticket) return "验证请求已失效"
      active = null
      if (completed && now() < ticket.deadline) ticket.result ?: "设备验证失败"
      else "设备验证超时，请重新连接"
    }
  }
}
