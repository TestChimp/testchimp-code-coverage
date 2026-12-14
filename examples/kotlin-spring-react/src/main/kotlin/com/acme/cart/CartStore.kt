package com.acme.cart

import java.util.concurrent.ConcurrentHashMap
import org.springframework.stereotype.Component

/** An in-memory cart shared by every request. */
@Component
class CartStore {
    private val quantities = ConcurrentHashMap<String, Int>()

    fun put(item: String, qty: Int): Int {
        quantities.merge(item, qty, Int::plus)
        return count()
    }

    fun count(): Int = quantities.values.sum()

    fun names(): List<String> = quantities.keys.sorted()
}
