<template>
  <div>
    <button class="bump" @click="Bump">{{ clicks }}</button>
    <button class="rename" @click="Rename('b')">rename</button>
    <button class="touch" @click="Touch">touch</button>
    <button class="reverse" @click="Reverse">reverse</button>
    <button class="louder" @click="Louder">louder</button>
    <button class="next" @click="Next">{{ step }}</button>
    <Row v-for="it in items" :key="it.id" where="ref" :item="it" :info="InfoOf(it.id)" />
    <Row v-for="it in plain" :key="it.id" where="var" :item="it" />
    <Row where="func" :item="First()" />
    <Row where="pair" :item="Pair()[0]" :info="Pair()" />
    <p class="speak">{{ Speak() }}</p>
    <p class="shape">{{ JSON.stringify(shape) }} {{ JSON.stringify(Two()) }} {{ level }}</p>
    <Detail v-bind="Given()" class="detail" />
    <Exposing ref="exposing" />
    <button class="exposed" @click="ReadExposed">{{ exposed }}</button>
  </div>
</template>

<script setup lang="go">
import (
	"slices"
	"syscall/js"

	"github.com/goesm-dev/gosfc/vue"
)

//goesm:import "./Row.vue"
var Row js.Value

//goesm:import "./Detail.vue"
var Detail js.Value

//goesm:import "./Exposing.vue"
var Exposing js.Value

type Item struct {
	ID   string   `json:"id"`
	Name string   `json:"name"`
	Tags []string `json:"tags"`
}

type Info struct {
	Length int `json:"length"`
}

items := vue.NewRef([]Item{{"a", "あ", []string{"x"}}, {"b", "い", nil}, {"c", "う", []string{"y", "z"}}})
plain := []Item{{"p", "plain", []string{"x"}}}
clicks := 0

func Bump() { clicks++ }

func Rename(id string) {
	next := slices.Clone(items.Get())
	for i := range next {
		if next[i].ID == id {
			next[i].Name += "+"
		}
	}
	items.Set(next)
}

// Touch changes an item in place, without telling the Ref: a call of a Go
// function by the template reads the bindings again.
func Touch() { items.Peek()[0].Name += "!" }

func Reverse() {
	next := slices.Clone(items.Get())
	slices.Reverse(next)
	items.Set(next)
}

func InfoOf(id string) *Info {
	for _, it := range items.Get() {
		if it.ID == id {
			return &Info{len(it.Tags)}
		}
	}
	return nil
}

func First() Item { return plain[0] }

func Pair() (Item, []Item) { return plain[0], plain }

// Louder gives a declared function another value, and shape one of another
// type, with a field less.
type Wide struct{ N, M int }
type Narrow struct{ N int }

var shape any = Wide{1, 2}

func Speak() string { return "hey" }
func Louder() {
	Speak = func() string { return "HEY" }
	shape = Narrow{1}
}

func Two() (Narrow, []string) { return Narrow{clicks}, []string{Speak()} }

// level is a Ref by what it embeds.
type Level struct{ *vue.Ref[int] }

level := &Level{vue.NewRef(3)}

// Next gives Detail other props: a field by its Go name, one of an embedded
// struct, and fields that are given and then left out.
step := vue.NewRef(0)

func Next() { step.Set(step.Get() + 1) }

func Given() map[string]any {
	switch step.Get() {
	case 0:
		return map[string]any{"title": "one", "Size": 3, "open": ""}
	case 1:
		return map[string]any{"title": "two", "Size": 3, "note": "n"}
	}
	return map[string]any{"Size": "5"}
}

exposing := vue.NewRef(js.Null())
exposed := vue.NewRef("")

func ReadExposed() { exposed.Set(exposing.Get().Get("answer").String()) }
</script>
