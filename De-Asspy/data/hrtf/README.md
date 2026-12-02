# Built-in heads (virtual speakers)

HRTF sets in the compact `.dahrtf` form the engine reads (`native/prodsp_space.h`), made with `tools/make-hrtf.py`
from these SOFA files (289 directions each, 16-bit):

| File | Source | Licence |
|---|---|---|
| `sadie-d1.dahrtf` | SADIE II, subject D1 (Neumann KU100), `D1_48K_24bit_256tap_FIR_SOFA.sofa` | Apache License 2.0 |
| `sadie-d2.dahrtf` | SADIE II, subject D2 (KEMAR), `D2_48K_24bit_256tap_FIR_SOFA.sofa` | Apache License 2.0 |
| `mit-kemar.dahrtf` | MIT Media Lab KEMAR, normal pinna (Gardner & Martin, 1994), `MIT_KEMAR_normal_pinna.sofa` | no usage restrictions; the authors ask to be cited |

- SADIE II Database: C. Armstrong, L. Thresh, D. Murphy, G. Kearney, "A Perceptual Evaluation of Individual and
  Non-Individual HRTFs: A Case Study of the SADIE II Database", Applied Sciences 8(11), 2029 (2018),
  doi:10.3390/app8112029. University of York Audio Lab, doi:10.5281/zenodo.10886409. Modified here: a subset of the
  directions, the common delay removed, 208 taps, 16-bit.
- MIT KEMAR: W. G. Gardner and K. D. Martin, "HRTF measurements of a KEMAR", J. Acoust. Soc. Am. 97(6), 3907-3908
  (1995). "This HRTF data is Copyright 1994 by the MIT Media Lab. It is provided without any usage restrictions."
