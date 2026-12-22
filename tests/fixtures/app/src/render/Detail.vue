<template>
  <p>{{ Text() }}</p>
</template>

<script setup lang="go">
import (
	"strconv"

	"github.com/goesm-dev/gosfc/vue"
)

type Heading struct {
	Title string `json:"title"`
}

type Props struct {
	Heading
	Size int `default:"4"`
	Open bool
	Note *string `json:"note"`
}

// titles are the titles a watcher saw.
titles := ""
vue.Watch(func() string { return props.Title }, func(t string) { titles += "<" + t + ">" })

func Text() string {
	note := "-"
	if props.Note != nil {
		note = *props.Note
	}
	return props.Title + " " + strconv.Itoa(props.Size) + " " + strconv.FormatBool(props.Open) + " " + note + " " + titles
}
</script>
