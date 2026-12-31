
  G21 G90  ( unit and mode )   ; note
$H
  $X  ; controls
G1X+.5 Y-.25 Z 1. F050
G02 X1 Y2 i -0.0 J+0.0
G10 L2 P1 X-5.25 Y0
G0X-0 Y.0 Z+.0
(foo ; bar) G1 Y2; (second) third
G1(embedded)X1.25Y-0.5
G1X- Y+ Z. F.
A1B2C3D.7
 A 1.0000000000000000001 B9999999999999999
G1 X1e-3 Y2e+3
  (unclosed G1 X3 Y2
(foo(bar) G0X4) ; trailing
;
