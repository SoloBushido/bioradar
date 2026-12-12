# BioRadar — v0.1 (mosquito wingbeat logger)

A phone web app that listens for mosquito-like wingbeat tones, saves a short clip with time, place and
temperature, and asks the person to label it. No install, no server, no ML. Data stays on the phone
until you export it.

## What's here

| File | What it does |
|---|---|
| `detector.js` | Signal processing. FFT → candidate fundamentals in 250–900 Hz that need a 2nd or 3rd harmonic → adaptive background suppression (steady fans/hum stop triggering) → pitch-continuity tracking → events. Runs in browser and Node. |
| `app.js` | Mic capture (AudioWorklet, with the browser's noise suppression/AGC/echo cancellation turned **off** because they erase tones), a 12 s ring buffer, WAV clip per event, geolocation, IndexedDB storage, labels, CSV export with location rounded to about 100 m by default. Includes a synthetic test source. |
| `index.html` | UI: start/stop, live spectrogram, detection list with playback and labels. |
| `test/detector.test.js` | 10 synthetic scenarios: noise, two flybys, steady hum, mosquito over hum, appliance switching on, pure whistle, sensitivity sweep, speed. |

## Run

```
node test/detector.test.js                 # all pass
python -m http.server 8765                 # then open http://localhost:8765
```

A phone needs **HTTPS** to use the microphone. The quickest way is to push the folder to GitHub Pages (or
any static host) and open it on the phone.

## What has been verified, and what has not

- **Verified:** detector behaviour on synthetic signals (tests). End to end in a desktop browser with the
  synthetic source: 4 flybys produced 4 detections at the right pitch, the 300 Hz hum produced none,
  labels persist, and the WAV clips are valid.
- **Not verified:** that it hears a **real mosquito** on a **real phone**. Not tested on iOS Safari or on
  Android. The synthetic signal is clean, with strong harmonics; real recordings will be messier.
  The thresholds (12 dB fundamental, 9 dB harmonic) are reasoned guesses, not tuned on field data.

## The honest assessment

**1. The pitch overstates what phones can do.** Phone mics pick up a mosquito only within a few
centimetres. "Distributed monitoring stations" implies phones passively hearing the environment. They
can't. Every viable deployment puts the phone where mosquitoes come close: held by a person, inside a bed
net, or next to a trap or lure. This decides the whole product, so design for it from the start.

**2. This has been done, at scale, by serious groups.**
- Stanford (Mukundarajan, Hol, Castillo, Newby, Prakash, *eLife* 2017,
  [doi:10.7554/eLife.27854](https://doi.org/10.7554/eLife.27854)) showed basic phones can capture
  species-specific wingbeats with time and location.
- Oxford's **HumBug** project put phones running the **MozzWear** app inside adapted bed nets in Tanzania
  and the DRC, with server-side species classification
  ([doi:10.1186/s41256-023-00298-y](https://doi.org/10.1186/s41256-023-00298-y),
  [doi:10.1186/s12936-025-05564-7](https://doi.org/10.1186/s12936-025-05564-7),
  [doi:10.1371/journal.pone.0314122](https://doi.org/10.1371/journal.pone.0314122)).
- Their participant studies (same papers) found that **payments and SMS reminders did not raise
  participation.** People were motivated mainly by learning what mosquitoes were in their own homes.

So rebuilding the sensor has no value. The open problems are the **feedback loop to the user**, **getting
data that is reliable enough for public-health use**, and **sustained participation**.

**3. Detection is not identification.** Pitch overlaps between species and shifts with temperature and
sex. Telling *Aedes* from *Culex* from *Anopheles* needs a classifier trained on labelled recordings, and
the claim must be validated against trap catches. This app deliberately does not guess species. It
collects the labelled clips such a classifier would need.

**4. "Biodiversity" broadly is a different product.** Birds are already handled well (BirdNET, Merlin).
For insects, loud singers (crickets, katydids, cicadas) are a better fit for phone mics than mosquitoes,
because they can be heard from metres away. If the real goal is biodiversity, that is the more feasible
wedge. If the goal is disease vectors, stay with mosquitoes and partner with a vector-control programme.

**5. Second-order risks.** Detection points are home locations at night (privacy, which is why export
coarsens location). False negatives can create false reassurance ("the app heard nothing, so no
mosquitoes"). Health agencies will ignore uncalibrated data. And browsers pause the mic when the screen is
off, which rules out overnight monitoring on a web app. That needs a native app.

## What would prove this wrong (or right)

- **Kill test:** across 20 or more real mosquitoes on 3 or more phone models, with the phone held about
  5 cm away, if fewer than 70% are detected, or there are more than 2 false positives per hour in a
  normal room, the threshold approach isn't enough. Move to a learned detector (for example, the HumBug
  models and data).
- **Value test:** would one vector-control officer change a decision based on this data? Ask before
  building more.

## Next steps (in order)

1. Host it on HTTPS and test it with real mosquitoes: a lab colony or a local insectary is ideal. Record
   the detection rate and false-positive rate per phone model.
2. Talk to one vector-control unit or the HumBug team before writing more code. Ask what data they would
   actually use, and in what format.
3. If the detector holds up, the next feature is **feedback to the user** (the evidence says that drives
   participation), not more DSP.
4. If overnight bed-net monitoring is the goal, port the detector to a native Android app with a
   foreground service.
