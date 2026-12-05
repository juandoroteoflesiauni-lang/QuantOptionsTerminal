# Criterios de aceptación IQCE

Pre-registro para exploración previa al corte. Los resultados del holdout quedan pendientes de la apertura autorizada después de cerrar datos, código y configuración. Los criterios siguientes provienen del mandato.

1. La diferencia emparejada Brier(completo) − Brier(benchmark 6) tiene IC bootstrap de sesión enteramente por debajo de cero para al menos 2 de 3 horizontes primarios en cada símbolo.
2. ECE ≤ 0,03 en calibración y ≤ 0,05 en holdout.
3. ROC-AUC y PR-AUC del completo mejoran al benchmark 6 al menos 0,02 OOS.
4. Conservar un bloque solo si retirarlo deteriora Brier o IC de forma significativa después de Benjamini–Hochberg.
5. Expectancy neta con IC enteramente positivo en holdout, escenario base de fills y latencia 250 ms.
6. Reportar coeficiente de variación por β en las ventanas walk-forward. El mandato deja sin fijar un límite numérico de estabilidad, que debe definirse antes de abrir el holdout para emitir un veredicto binario.
7. Reportar abstención por calidad y error condicional de señales emitidas. El mandato deja sin fijar un margen cuantitativo para «materialmente mayor», que debe definirse antes de abrir el holdout.

Los IC comparan predicciones emparejadas sobre las mismas muestras. La selección y la calibración usan únicamente historia anterior al test. El análisis de continuación a 30 minutos se informa como secundario y queda fuera del criterio 1. Los criterios de rentabilidad y calidad L1 quedan no evaluables sin cobertura verificada.
