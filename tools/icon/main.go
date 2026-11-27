// Convert the original PNG to a multi-size Windows ICO using only Go's standard library.
package main

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/color"
	_ "image/png"
	"log"
	"os"
)

func main() {
	input, err := os.Open("web/branding/peerstream-logo.png")
	if err != nil {
		log.Fatal(err)
	}
	defer input.Close()
	source, _, err := image.Decode(input)
	if err != nil {
		log.Fatal(err)
	}
	sizes := []int{16, 24, 32, 48, 64, 128, 256}
	var out bytes.Buffer
	write := func(v any) {
		if err := binary.Write(&out, binary.LittleEndian, v); err != nil {
			log.Fatal(err)
		}
	}
	write(uint16(0))
	write(uint16(1))
	write(uint16(len(sizes)))
	offset := 6 + 16*len(sizes)
	images := make([][]byte, len(sizes))
	for i, size := range sizes {
		images[i] = bitmap(source, size)
		write(uint8(size))
		write(uint8(size))
		write(uint8(0))
		write(uint8(0))
		write(uint16(1))
		write(uint16(32))
		write(uint32(len(images[i])))
		write(uint32(offset))
		offset += len(images[i])
	}
	for _, data := range images {
		out.Write(data)
	}
	if err := os.WriteFile("web/branding/peerstream.ico", out.Bytes(), 0644); err != nil {
		log.Fatal(err)
	}
}

func bitmap(source image.Image, size int) []byte {
	var out bytes.Buffer
	write := func(v any) { _ = binary.Write(&out, binary.LittleEndian, v) }
	maskStride := ((size + 31) / 32) * 4
	write(uint32(40))
	write(int32(size))
	write(int32(size * 2))
	write(uint16(1))
	write(uint16(32))
	write(uint32(0))
	write(uint32(size*size*4 + maskStride*size))
	write([4]uint32{})
	bounds := source.Bounds()
	for y := size - 1; y >= 0; y-- {
		for x := 0; x < size; x++ {
			// Area average in premultiplied space preserves transparent edges at small sizes.
			x0, x1 := bounds.Min.X+x*bounds.Dx()/size, bounds.Min.X+(x+1)*bounds.Dx()/size
			y0, y1 := bounds.Min.Y+y*bounds.Dy()/size, bounds.Min.Y+(y+1)*bounds.Dy()/size
			var r, g, b, a, n uint64
			for sy := y0; sy < y1; sy++ {
				for sx := x0; sx < x1; sx++ {
					cr, cg, cb, ca := source.At(sx, sy).RGBA()
					r += uint64(cr)
					g += uint64(cg)
					b += uint64(cb)
					a += uint64(ca)
					n++
				}
			}
			pixel := color.NRGBAModel.Convert(color.RGBA64{R: uint16(r / n), G: uint16(g / n), B: uint16(b / n), A: uint16(a / n)}).(color.NRGBA)
			out.Write([]byte{pixel.B, pixel.G, pixel.R, pixel.A})
		}
	}
	out.Write(make([]byte, maskStride*size))
	return out.Bytes()
}
