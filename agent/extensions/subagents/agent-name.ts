// Port of Anvil's data/core/agent_name.lua. Word order is part of the hash mapping.
const adjectives = `able agile amber ample azure bold brave breezy bright brisk bubbly calm
candid cheery chirpy clear clever cosmic cozy crisp cuddly curly dapper daring
deft dreamy dusky eager early easy epic fair fancy fast feisty fiery fine
floral fluffy frank free fresh frosty frugal funky gentle giddy glad golden
grand happy hardy hazy hearty honest humble jazzy jolly jovial keen kind
lively lofty loyal lucid lucky lunar mellow merry mighty minty misty modest
mossy neat nifty nimble noble peppy perky placid plucky poised polar polite
proud quick quiet quirky rapid ready rosy royal rugged rustic sage serene
shiny silent silver simple sleek smart smooth snappy snowy social solar solid
sonic spry spunky stable steady stoic sturdy sunlit sunny super swift tender
tidy timely trusty upbeat urban velvet vivid warm wise witty woolly zesty`.split(/\s+/);

const animals = `alpaca badger bat bear beaver bee beetle bison boar bobcat camel cat cicada
clam cobra condor cougar coyote crab crane crow deer dingo dodo donkey
dove duck eagle eel egret elk emu falcon ferret finch fox frog gecko gerbil
gibbon goat goose gopher grouse hare hawk heron hippo hornet horse hyena ibex
ibis iguana impala jackal jaguar jay kiwi koala lark lemur lion llama lynx
macaw magpie marten mink minnow mole moose moth mouse mule newt orca oriole
osprey otter owl ox oyster panda parrot pigeon pony possum prawn puffin puma
python quail rabbit raven rhino robin salmon seal shark sheep shrew shrimp
skunk sloth snail squid stork swan tapir tern thrush tiger toad toucan trout
tuna turtle urchin vole walrus wasp weasel whale wolf wombat wren yak zebra`.split(/\s+/);

export function agentName(id: string): string {
	let hash = 0;
	for (const byte of Buffer.from(id, 'utf8')) hash = (hash * 31 + byte) % 2147483647;
	return `${adjectives[hash % adjectives.length]}-${animals[Math.floor(hash / adjectives.length) % animals.length]}`;
}
