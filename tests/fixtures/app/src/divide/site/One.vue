<template>
  <p class="text">{{ Text }}</p>
  <Badge />
</template>

<script setup lang="go">
import (
	"strconv"
	"syscall/js"

	"example.com/fixture/src/divide/words"
)

//goesm:import "../ui/Badge.vue"
var Badge js.Value

var Text = strconv.Itoa(words.Next()) + " " + words.ForOne()
</script>
