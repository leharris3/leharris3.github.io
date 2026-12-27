---
layout: post
title: "How good are radar rainfall estimates in the United States?"
date: 2026-11-29
description: "Weather radar underestimates rain across much of the American West. We mapped where it goes wrong, then trained neural networks to correct it."
tags: ["MRMS", "quantitative precipitation estimation (QPE)", "AI-written"]
categories:
---

##### AI disclosure

Gemini Helium rewrote this blog post because the site owner is a lazy bum!

Over nine hours spanning 8–9 December 2025, an atmospheric river dropped up to 100 millimeters of rain along the Pacific Northwest coast, yet the nation's real-time radar rainfall map missed 43% of what gauges on the ground measured. A coastal radar site (KLGX) had been excluded from the mosaic that winter, leaving a blind spot right where the storm hit hardest. That map, the [Multi-Radar Multi-Sensor](https://mrms.nssl.noaa.gov/) (MRMS) Radar Only product, stitches together America's WSR-88D weather radars at roughly 1-kilometer resolution every two minutes for forecasters, flood models, and water managers. In a [new preprint](https://arxiv.org/abs/2612.40160) with Danish Mansoor and Auroop Ganguly, we evaluate how well MRMS measures liquid rainfall across the contiguous United States in the 2020s and introduce a deep learning framework that corrects its biases while quantifying how uncertain each estimate is.

##### Where is MRMS biased?

Radar doesn't catch rain in a bucket; it sends out pulses, measures echoes from drops overhead, and translates them into rainfall at the ground. As the beam travels away from a tower, it climbs above shallow rain, and mountains can block it outright. Comparing hourly MRMS Radar Only estimates against more than 16,500 quality-controlled rain gauges—over 19 million wet, liquid-only hours from January 2021 to September 2026—shows why that matters. Nationwide, MRMS averages out nearly unbiased (1.3% low), yet that average masks a sharp east-west divide. East of 100°W it runs slightly wet with tighter agreement, whereas west of 100°W it underestimates total rainfall by 23.2% with far more scatter. Errors grow sharpest in the cool season, in mountainous terrain, and far from radars—falling 62% low where MRMS's own radar quality index drops to 0.2 or below. Yet poor coverage isn't the only culprit: shallow warm rain, below-beam growth, or instrumentation quirks can leave radar running around a third short even under strong coverage. Explore the pattern below.

{% include mrms_map.liquid %}

<div class="caption">
  Figure 1. MRMS compared with rain gauges, January 2021 to September 2026. MBR (mean bias ratio) is total radar rainfall divided by total gauge rainfall: blue means the radar reported too little rain, and red means too much. CC is the correlation between the two, and RMSE is the typical size of the error. Drag the time slider, pick a season, or click a gauge to see its record. The map leaves out the lightest rain, so its values differ slightly from those in the paper.
</div>

##### Can machine learning improve radar rainfall estimates?

Because radar errors blend fixed terrain effects with storm-to-storm surprises, a static adjustment factor isn't enough. We built product error networks (PENs), extending classical product error decomposition by modeling both error terms with neural networks. After removing an overall bias factor, the first network—a multilayer perceptron—predicts expected gauge rainfall from MRMS estimates and radar diagnostics alongside short-range HRRR weather forecasts, terrain, radar geometry, location, and timing. The second learns the probability distribution of whatever multiplicative error remains; in the 1-hour model, it is a convolutional neural network that also reads spatial patches of recent 15-minute radar rainfall and hourly forecasts. Trained separately for 1-, 3-, 6-, and 24-hour windows, PENs output both a corrected rainfall estimate and a full uncertainty distribution—probabilistic guidance that operational MRMS does not yet provide.

Trained on 2021–2023, validated on 2024, and tested across the unseen year of 2025, PENs substantially outperformed two established probabilistic baselines in both accuracy and uncertainty. Nationwide, hourly mean absolute error fell by 23.0%, continuous ranked probability score (CRPS) improved by 20.1% over the best baseline, roughly three-quarters of gauges moved closer to unbiased, and gains held nearly unchanged across 2,786 gauges kept out of training and validation. In the West, the dry bias largely vanished (mean bias ratio rising from 0.75 to 0.93) while correlation jumped by 38.7%. In the December 2025 Pacific Northwest storm, PENs pushed the bias ratio from 0.57 to 0.98, cut hourly error by 40.7%, doubled correlation, and even beat the delayed gauge-adjusted MRMS Pass@2 product—despite KLGX operating normally during most of training. Similar bias fixes appeared in Northern California (0.64 to 0.97) and Southeast Texas (0.72 to 0.96), with feature attribution pointing mainly to location, HRRR forecasts, and recent radar patterns. Still, limits remain: we only evaluated liquid wet hours (excluding snow, hail, and hours below 0.1 millimeters), and for the rarest, most intense 1- and 3-hour bursts nationwide (top 0.1%), raw MRMS still edges out PENs—driven by the East—though PENs lead at 6- and 24-hour windows and dominate across the West from 3 hours onward. Testing PENs inside real-time forecasting and flood-modeling pipelines comes next; for the full study, [read the paper](https://arxiv.org/abs/2612.40160).

If you enjoyed this article, cite it!

```bibtex
@article{harrisMRMSQPEskill,
  title={How good are radar rainfall estimates in the United States?},
  author={Harris, Levi},
  year={2026}
}
```
