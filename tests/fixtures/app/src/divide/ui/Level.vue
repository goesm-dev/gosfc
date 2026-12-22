<template>
  <p class="level">{{ Text }}</p>
</template>

<script setup lang="go">
import (
	"fmt"

	"example.com/fixture/src/divide/words"
)

var Text = fmt.Sprint(words.Level(2))
</script>
