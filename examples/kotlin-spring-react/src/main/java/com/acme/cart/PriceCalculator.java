package com.acme.cart;

/** The module's one Java class, so both build/classes/kotlin/main and build/classes/java/main exist. */
public final class PriceCalculator {
    private PriceCalculator() {}

    public static int lineCents(int qty) {
        return qty * 250;
    }
}
