// This file sits in src/main/kotlin/web/ but declares package com.acme.cart.api. Kotlin allows that, and
// JaCoCo reports it as com/acme/cart/api/SummaryController.kt, which no folder on disk matches.
package com.acme.cart.api

import com.acme.cart.CartStore
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController

@RestController
@RequestMapping("/api")
class SummaryController(private val store: CartStore) {

    @GetMapping("/summary")
    fun summary(): Map<String, Any> {
        val names = store.names()
        return mapOf("count" to store.count(), "items" to names)
    }
}
