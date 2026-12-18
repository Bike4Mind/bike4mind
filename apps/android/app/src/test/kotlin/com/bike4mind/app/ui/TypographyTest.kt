package com.bike4mind.app.ui

import androidx.compose.ui.text.font.FontWeight
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class TypographyTest {
    private val typography = brandTypography()
    private val roles = listOf(
        typography.displayLarge, typography.displayMedium, typography.displaySmall,
        typography.headlineLarge, typography.headlineMedium, typography.headlineSmall,
        typography.titleLarge, typography.titleMedium, typography.titleSmall,
        typography.bodyLarge, typography.bodyMedium, typography.bodySmall,
        typography.labelLarge, typography.labelMedium, typography.labelSmall,
    )

    @Test
    fun everyRoleUsesTheBrandFamily() {
        assertTrue(roles.all { it.fontFamily == BrandFontFamily })
    }

    @Test
    fun bodyRolesFollowTheTokenRamp() {
        assertEquals(BrandTokens.Typography.Size.md, typography.bodyLarge.fontSize)
        assertEquals(BrandTokens.Typography.Size.sm, typography.bodyMedium.fontSize)
        assertEquals(BrandTokens.Typography.Size.xs, typography.bodySmall.fontSize)
        assertEquals(FontWeight.Normal, typography.bodyLarge.fontWeight)
        assertEquals(FontWeight.Normal, typography.bodyMedium.fontWeight)
        assertEquals(FontWeight.Normal, typography.bodySmall.fontWeight)
    }

    @Test
    fun lineHeightIsTheTokenMultipleOfTheSize() {
        val body = typography.bodyLarge
        assertEquals(body.fontSize * BrandTokens.Typography.LineHeight.md, body.lineHeight)
    }
}
