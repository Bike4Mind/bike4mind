package com.bike4mind.app.ui

import androidx.compose.material3.Typography
import androidx.compose.ui.text.ExperimentalTextApi
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.TextUnit
import com.bike4mind.app.R

private val brandWeights = BrandTokens.Typography.Weight.let { listOf(it.sm, it.md, it.lg, it.xl) }

/**
 * Libre Franklin from the single variable font shared with the iOS app. One file serves every weight: each
 * [Font] pins the `wght` axis (API 26+, minSdk is 28).
 */
@OptIn(ExperimentalTextApi::class)
val BrandFontFamily: FontFamily = FontFamily(
    (brandWeights + FontWeight.Normal.weight).distinct().map { weight ->
        Font(
            resId = R.font.libre_franklin,
            weight = FontWeight(weight),
            variationSettings = FontVariation.Settings(FontVariation.weight(weight)),
        )
    },
)

private fun brandStyle(size: TextUnit, weight: Int, lineHeightMultiple: Float) = TextStyle(
    fontFamily = BrandFontFamily,
    fontWeight = FontWeight(weight),
    fontSize = size,
    lineHeight = size * lineHeightMultiple,
)

/**
 * The Material 3 type scale mapped onto the brand ramp. Material roles with no token counterpart reuse the
 * nearest step; every role carries [BrandFontFamily]. Exposed separately from [B4MTheme] for testing.
 */
internal fun brandTypography(): Typography {
    val size = BrandTokens.Typography.Size
    val weight = BrandTokens.Typography.Weight
    val lineHeight = BrandTokens.Typography.LineHeight
    return Typography(
        displayLarge = brandStyle(size.xl4, weight.md, lineHeight.xs),
        displayMedium = brandStyle(size.xl3, weight.md, lineHeight.xs),
        displaySmall = brandStyle(size.xl2, weight.md, lineHeight.sm),
        headlineLarge = brandStyle(size.xl3, weight.lg, lineHeight.xs),
        headlineMedium = brandStyle(size.xl2, weight.lg, lineHeight.sm),
        headlineSmall = brandStyle(size.xl, weight.lg, lineHeight.sm),
        titleLarge = brandStyle(size.xl, weight.lg, lineHeight.md),
        titleMedium = brandStyle(size.md, weight.lg, lineHeight.md),
        titleSmall = brandStyle(size.sm, weight.lg, lineHeight.md),
        bodyLarge = brandStyle(size.md, FontWeight.Normal.weight, lineHeight.md),
        bodyMedium = brandStyle(size.sm, FontWeight.Normal.weight, lineHeight.md),
        bodySmall = brandStyle(size.xs, FontWeight.Normal.weight, lineHeight.md),
        labelLarge = brandStyle(size.sm, weight.lg, lineHeight.md),
        labelMedium = brandStyle(size.xs, weight.lg, lineHeight.md),
        labelSmall = brandStyle(size.xs, FontWeight.Normal.weight, lineHeight.md),
    )
}
