# Motion fixture

`motion-source.mp4` contains FFmpeg test frames and a sine track with two programmed pauses. It supports upload, trim, original-audio and subtitle-timing tests.

```sh
ffmpeg -f lavfi -i "testsrc2=s=720x1280:r=30:d=6" \
  -f lavfi -i "aevalsrc=if(between(t\,2.208\,2.64)+between(t\,3.63\,4.03)\,0\,0.20*sin(2*PI*440*t)):s=48000:d=6" \
  -c:v libx264 -threads 1 -preset veryfast -crf 19 -pix_fmt yuv420p -c:a aac \
  -movflags +faststart test/fixtures/motion-source.mp4
```
