package com.acme.cart

import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.RestController

@RestController
@RequestMapping("/api")
class CartController(private val store: CartStore) {

    @PostMapping("/cart")
    fun add(@RequestParam item: String, @RequestParam qty: Int): Map<String, Int> {
        val count = store.put(item, qty)
        return mapOf("count" to count, "cents" to PriceCalculator.lineCents(qty))
    }

    // Nothing in the tests calls this, so its evidence should show zero covered lines.
    @PostMapping("/refund")
    fun refund(@RequestParam item: String): Map<String, String> {
        val status = "refunded " + item
        return mapOf("status" to status)
    }
}
