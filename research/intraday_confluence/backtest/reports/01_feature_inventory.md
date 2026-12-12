# Inventario de features de Fase 1

Diagnósticos del primer tramo de entrenamiento utilizable. Distancias, ATR y volatilidad son causales. El diferencial QQQ–SPY usa beta unitaria como referencia exploratoria. POC/VAH/VAL, RVOL, VIX y cuantiles de régimen quedan pendientes en esta primera implementación.

| Feature | VIF |
| --- | ---: |
| vwap_distance | 12.4839 |
| avwap_distance | 12.6150 |
| zone_distance | 1.1831 |
| zone_width | 2.5835 |
| zone_level_count | 2.5861 |
| atr_ratio | 3.5110 |
| approach_side | 1.5736 |
| cusum | 1.7389 |
| realized_volatility | 3.5839 |
| sign_alignment_1m | 1.0301 |
| sign_alignment_5m | 1.0264 |
| qqq_minus_spy_5m | 1.3834 |

## Correlación de Pearson

```text
                     vwap_distance  avwap_distance  zone_distance  zone_width  zone_level_count  atr_ratio  approach_side   cusum  realized_volatility  sign_alignment_1m  sign_alignment_5m  qqq_minus_spy_5m
vwap_distance               1.0000          0.9586         0.0081     -0.0495           -0.0365    -0.0879        -0.0767  0.2318              -0.0968            -0.0299            -0.0404            0.1382
avwap_distance              0.9586          1.0000         0.0048     -0.0507           -0.0385    -0.0695        -0.0856  0.2566              -0.0903            -0.0192            -0.0338            0.1519
zone_distance               0.0081          0.0048         1.0000     -0.0193           -0.0170    -0.0254         0.3644 -0.0538              -0.0242             0.0011            -0.0052           -0.0370
zone_width                 -0.0495         -0.0507        -0.0193      1.0000            0.7821     0.0626        -0.0137 -0.0105               0.1051             0.0158            -0.0078            0.0004
zone_level_count           -0.0365         -0.0385        -0.0170      0.7821            1.0000     0.0644        -0.0100  0.0073               0.1111             0.0151            -0.0011            0.0018
atr_ratio                  -0.0879         -0.0695        -0.0254      0.0626            0.0644     1.0000        -0.0449  0.0513               0.8408             0.0729             0.0391            0.0306
approach_side              -0.0767         -0.0856         0.3644     -0.0137           -0.0100    -0.0449         1.0000 -0.4890              -0.0404            -0.0162             0.0013           -0.3284
cusum                       0.2318          0.2566        -0.0538     -0.0105            0.0073     0.0513        -0.4890  1.0000               0.0015            -0.0137            -0.0101            0.5175
realized_volatility        -0.0968         -0.0903        -0.0242      0.1051            0.1111     0.8408        -0.0404  0.0015               1.0000             0.1251             0.0966            0.0076
sign_alignment_1m          -0.0299         -0.0192         0.0011      0.0158            0.0151     0.0729        -0.0162 -0.0137               0.1251             1.0000             0.1045           -0.0124
sign_alignment_5m          -0.0404         -0.0338        -0.0052     -0.0078           -0.0011     0.0391         0.0013 -0.0101               0.0966             0.1045             1.0000            0.0137
qqq_minus_spy_5m            0.1382          0.1519        -0.0370      0.0004            0.0018     0.0306        -0.3284  0.5175               0.0076            -0.0124             0.0137            1.0000
```
